import {
  type AppPlanBase,
  type CheckResult,
  type ListenerObservation,
  ServiceName,
  type ServicePlan,
  type StartedService,
} from "@lando/sdk/schema";
import type { EventServiceShape, ScanEndpoint, UrlScannerShape } from "@lando/sdk/services";
import { makeTaskTree } from "@lando/sdk/task-progress";
import { Effect } from "effect";
import { resolveRouterDefaultDomain } from "../config/router-default-domain.ts";
import { warnIfLocalCaUntrusted } from "../http/local-ca-trust.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { endpointScanPolicy } from "../services/endpoint-scan.ts";
import { prepareScanAddress } from "../subsystems/scanner/connection-targets.ts";
import { resolveScanRedactor } from "../subsystems/scanner/redactor.ts";
import { failedScanEndpoint } from "../subsystems/scanner/scan-target.ts";
import {
  type ScanTargetUrl,
  keyScanTargets,
  needsListenerEvidence,
  planScanOutcome,
  selectScanTargets,
} from "./post-start-scan-outcome.ts";
import { activeHostHttpAddresses } from "./service-connections.ts";
import { startScanTreeId } from "./start-progress.ts";

export type { ScanTargetUrl } from "./post-start-scan-outcome.ts";

export interface PostStartScanInput<E = never> {
  readonly select?: (available: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, E>;
  readonly scanner: UrlScannerShape;
  readonly plan: AppPlanBase;
  readonly events: Pick<EventServiceShape, "publish">;
  readonly observeListener?: (service: ServicePlan) => Effect.Effect<ListenerObservation | undefined>;
  readonly urls: ReadonlyArray<ScanTargetUrl>;
  readonly publishedOrigins?: readonly string[];
  /** Progress tree id; start's scan tree unless the caller owns another. */
  readonly treeId?: string;
}
export const startupScanUrls = (
  plan: AppPlanBase,
  services: readonly StartedService[],
): PostStartScanInput["urls"] => {
  const targets = services.flatMap((service) => {
    const name = ServiceName.make(service.name);
    const planned = plan.services[name];
    if (planned?.scanner?.enabled === false) return [];
    return activeHostHttpAddresses(service).map((address) => {
      const path = endpointScanPolicy(planned, address.endpoint)?.path ?? planned?.scanner?.path ?? "/";
      return {
        service: name,
        endpoint: address.endpoint,
        via: address.via,
        ...prepareScanAddress(address, path),
      };
    });
  });
  return [...new Map(targets.map((target) => [`${target.service}/${target.url}`, target])).values()];
};

export const runPostStartScan = Effect.fnUntraced(function* <E = never>(
  input: PostStartScanInput<E>,
): Effect.fn.Return<ReadonlyArray<CheckResult>, E> {
  const selected = selectScanTargets(input.urls, input.plan);
  const redactor = yield* resolveScanRedactor;
  const redact = (value: string): string => redactor.redactString(value);
  let targets = keyScanTargets(selected, redact);
  if (input.select !== undefined) {
    const kept = new Set(yield* input.select(targets.map(({ id }) => id)));
    targets = targets.filter(({ id }) => kept.has(id));
  }
  if (targets.length === 0) return [];
  const defaultDomain = yield* resolveRouterDefaultDomain;
  const listeners = new Map(
    yield* Effect.forEach(Object.values(input.plan.services), (service) =>
      Effect.cached(Effect.suspend(() => input.observeListener?.(service) ?? Effect.succeed(undefined))).pipe(
        Effect.map((observe) => [service.name, observe] as const),
      ),
    ),
  );
  const events = {
    publish: (event: Parameters<EventServiceShape["publish"]>[0]) =>
      Effect.suspend(() => input.events.publish(event)).pipe(Effect.catchCause(() => Effect.void)),
  };
  const tree = makeTaskTree(events, {
    parentId: input.treeId ?? startScanTreeId(input.plan.id),
    label: redact(`Checking ${input.plan.name}`),
    children: targets.map((target) => ({ id: target.id, label: redact(target.label) })),
    prefixChildIds: true,
  });
  return yield* tree.start.pipe(
    Effect.andThen(
      Effect.forEach(
        targets,
        Effect.fnUntraced(function* (target) {
          yield* tree.startTask(target.id);
          const settled: { readonly endpoint: ScanEndpoint; readonly reported: boolean } =
            target.problem !== undefined
              ? {
                  endpoint: failedScanEndpoint(target, target.problem),
                  reported: false,
                }
              : yield* Effect.result(
                  input.scanner.scan(input.plan.id, {
                    plan: input.plan,
                    ...(input.publishedOrigins === undefined
                      ? {}
                      : { publishedOrigins: input.publishedOrigins }),
                    urls: [
                      {
                        service: target.service,
                        url: target.url,
                        ...(target.endpoint === undefined ? {} : { endpoint: target.endpoint }),
                      },
                    ],
                    onAttempt: (attempt) =>
                      (attempt.verdict !== "lando-error" && attempt.verdict !== "service-error") ||
                      attempt.willRetry === false ||
                      attempt.attempt >= attempt.maxAttempts
                        ? Effect.void
                        : tree.detail(
                            target.id,
                            "stderr",
                            redact(
                              `attempt ${attempt.attempt}/${attempt.maxAttempts}: ${attempt.detail ?? "no response"}`,
                            ),
                          ),
                  }),
                ).pipe(
                  Effect.map((scanned): { readonly endpoint: ScanEndpoint; readonly reported: boolean } =>
                    scanned._tag === "Failure"
                      ? {
                          endpoint: failedScanEndpoint(target, scanned.failure.message),
                          reported: false,
                        }
                      : {
                          endpoint:
                            scanned.success.endpoints[0] ??
                            failedScanEndpoint(target, "no response reported"),
                          reported: scanned.success.endpoints.length > 0,
                        },
                  ),
                );
          const { endpoint, reported } = settled;
          const service = input.plan.services[target.service];
          const evidence =
            needsListenerEvidence({ target, endpoint, reported, service }) && service !== undefined
              ? yield* listeners.get(service.name) ?? Effect.succeed(undefined)
              : undefined;
          const outcome = planScanOutcome({ target, endpoint, reported, service, evidence, defaultDomain });
          const { verdict, cause, listener } = outcome;
          const detail = redact(outcome.detail);
          const diagnostic = outcome.finding;
          const remediation = outcome.remediation === undefined ? undefined : redact(outcome.remediation);
          // A Lando failure's next step is its remediation; an idle result has its own.
          const nextStep =
            verdict === "lando-error"
              ? remediation
              : verdict === "expected" && endpoint.next !== undefined
                ? redact(endpoint.next)
                : undefined;
          const status = endpoint.statusCode ?? "HTTP response";
          let message: string;
          switch (verdict) {
            case "ready":
              message = `${target.label} · ${endpoint.detail ?? status}`;
              yield* tree.completeTask(target.id, redact(message));
              break;
            case "expected":
              message = `${target.label} · expected: ${detail}${nextStep === undefined ? "" : `; ${nextStep.charAt(0).toLowerCase()}${nextStep.slice(1)}`}`;
              yield* tree.infoTask(target.id, redact(message));
              break;
            case "app-error":
              message = `${target.label} · ${typeof status === "number" && status >= 300 && status < 400 && endpoint.detail !== undefined ? detail : `your app returned ${status}`}`;
              yield* tree.infoTask(target.id, redact(message));
              break;
            case "service-error":
              message = `${target.label} · web server returned ${status}`;
              yield* tree.warnTask(target.id, redact(message));
              break;
            case "lando-error":
              message = `${target.label} · unreachable: ${detail}`;
              yield* tree.warnTask(target.id, redact(message));
              yield* publishCommandWarnings(
                [
                  {
                    code: "LANDO_URL_UNREACHABLE",
                    message: redact(
                      `Lando could not reach ${target.url}: ${detail}${diagnostic === undefined ? "" : `. ${diagnostic.charAt(0).toUpperCase()}${diagnostic.slice(1)}.`}`,
                    ),
                    ...(remediation === undefined ? {} : { remediation }),
                    context: {
                      url: redact(target.url),
                      ...(cause === undefined ? {} : { cause }),
                    },
                  },
                ],
                { events },
              );
              break;
            default: {
              const unreachable: never = verdict;
              return unreachable;
            }
          }
          return {
            id: target.id,
            kind: "http" as const,
            service: target.service,
            url: redact(target.url),
            verdict,
            ...(endpoint.statusCode === undefined ? {} : { statusCode: endpoint.statusCode }),
            ...(cause === undefined ? {} : { cause }),
            message: redact(message),
            ...(verdict === "ready" && endpoint.detail === undefined ? {} : { detail }),
            ...(nextStep === undefined ? {} : { next: nextStep }),
            ...(listener === undefined
              ? {}
              : {
                  listener: {
                    ...listener,
                    service: redact(listener.service),
                    listening: listener.listening.map((binding) => ({
                      ...binding,
                      address: redact(binding.address),
                    })),
                  },
                }),
          } satisfies CheckResult;
        }),
        { concurrency: 4 },
      ),
    ),
    Effect.tap((checks) => {
      const errors = checks.filter(
        (check) => check.verdict === "app-error" || check.verdict === "service-error",
      ).length;
      const unreachable = checks.filter((check) => check.verdict === "lando-error").length;
      const expected = checks.filter((check) => check.verdict === "expected").length;
      const urls = (count: number) => `${count} URL${count === 1 ? "" : "s"}`;
      const parts: string[] = [];
      if (errors > 0) parts.push(`${urls(errors)} returned errors`);
      if (unreachable > 0) parts.push(`${unreachable} unreachable`);
      if (expected > 0) parts.push(`${expected} expected`);
      return warnIfLocalCaUntrusted(targets.filter((target) => target.problem === undefined)).pipe(
        Effect.andThen(
          tree.settleSuccess(
            redact(
              parts.length === 0
                ? `${input.plan.name} answered on ${urls(checks.length)}`
                : `${input.plan.name} checked · ${parts.join(", ")}`,
            ),
          ),
        ),
      );
    }),
    Effect.onInterrupt(() => tree.settleInterrupt(redact(`${input.plan.name} check interrupted`))),
  );
});
