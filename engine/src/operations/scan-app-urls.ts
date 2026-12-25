import { observeTcpListener } from "@lando/container-runtime/listener-observation";
import type { AppPlanBase, StartedService } from "@lando/sdk/schema";
import { EventService, type RuntimeProviderShape, UrlScanner } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { resolveScanRedactor } from "../subsystems/scanner/redactor.ts";
import { runPostStartScan, startupScanUrls } from "./post-start-scan.ts";
import { type ScanTargetUrl, scanCheckId, selectScanTargets } from "./post-start-scan-outcome.ts";

export interface ScanAppUrlsInput<E> {
  readonly plan: AppPlanBase;
  readonly provider: Pick<RuntimeProviderShape, "execStream">;
  readonly services: readonly StartedService[];
  /**
   * Narrows the checks before any probe. It receives every check id in plan order and returns the
   * ids to run, or fails with the caller's own error.
   */
  readonly select?: (available: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, E>;
  readonly treeId?: string;
}

/**
 * The one scan entry: builds the targets of the given services, except parked ones, reads listener
 * evidence through the provider, and checks them. Without a `UrlScanner` in context it returns `undefined`.
 */
export const scanSelectedAppUrls = Effect.fnUntraced(function* <E>(input: ScanAppUrlsInput<E>) {
  const scanner = yield* Effect.serviceOption(UrlScanner);
  if (Option.isNone(scanner)) return undefined;
  const { plan, provider } = input;
  const events = yield* EventService;
  // A parked service runs Lando's holding process, so nothing it would serve is listening.
  const urls = startupScanUrls(
    plan,
    input.services.filter((service) => service.parked !== true),
  );
  const publishedOrigins = urls.flatMap(({ url, problem }) => {
    const origin = problem === undefined ? URL.parse(url)?.origin : undefined;
    return origin === undefined ? [] : [origin];
  });
  const selected = input.select === undefined ? urls : yield* selectChecks(plan, urls, input.select);
  return yield* runPostStartScan({
    scanner: scanner.value,
    plan,
    events,
    urls: selected,
    publishedOrigins,
    ...(input.treeId === undefined ? {} : { treeId: input.treeId }),
    observeListener: (service) =>
      observeTcpListener(service, (command) =>
        provider.execStream({ app: plan.id, service: service.name, plan }, command),
      ),
  });
});

const selectChecks = Effect.fnUntraced(function* <E>(
  plan: AppPlanBase,
  urls: ReadonlyArray<ScanTargetUrl>,
  select: NonNullable<ScanAppUrlsInput<E>["select"]>,
) {
  const redactor = yield* resolveScanRedactor;
  const redact = (value: string): string => redactor.redactString(value);
  const checks = selectScanTargets(urls, plan).map((target) => ({ target, id: scanCheckId(target, redact) }));
  const kept = new Set(yield* select([...new Set(checks.map(({ id }) => id))]));
  return checks.flatMap(({ target, id }) => (kept.has(id) ? [target] : []));
});

/** The scan entry for callers that check every target, so no caller error can widen their channel. */
export const scanAppUrls = (input: Omit<ScanAppUrlsInput<never>, "select">) =>
  scanSelectedAppUrls<never>(input);
