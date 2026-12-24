import {
  incarnationLogSince,
  startupFailureLogLines,
  startupFailureLogLookback,
} from "@lando/container-runtime/data-version-diagnostic";
import { completionIntentServices } from "@lando/container-runtime/dependency-gates";
import {
  compareIncarnations,
  confirmSameIncarnation,
  serviceIncarnation,
} from "@lando/container-runtime/incarnation";
import { observeTcpListener } from "@lando/container-runtime/listener-observation";
import {
  type BoundedLogTail,
  SERVICE_LOG_TAIL_NOTICE,
  SERVICE_LOG_TAIL_REPORT,
  redactedLogTail,
} from "@lando/container-runtime/log-tail";
import { startLogFindings } from "@lando/container-runtime/start-failure";
import { isSupervisedService } from "@lando/container-runtime/supervision";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { ServiceNotReadyError } from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, classifyDataVersionRefusal } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Cause, Duration, Effect, Option, Stream } from "effect";
import { serviceNotReady } from "./service-not-ready.ts";

export interface ReadinessTarget {
  readonly provider: RuntimeProviderShape;
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
}

export const isSupervisedTarget = (target: ReadinessTarget): boolean => {
  const service = target.plan.services[target.service];
  return (
    service !== undefined &&
    !completionIntentServices(target.plan).has(String(target.service)) &&
    isSupervisedService(service)
  );
};

export const redactorForReadiness = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(RedactionService);
  return Option.isSome(service)
    ? yield* service.value.forProfile("secrets", { sourceEnv: { ...process.env } })
    : createStandaloneRedactor("secrets", { sourceEnv: { ...process.env } });
});

interface ReadinessFailureRecord {
  readonly runtime: ServiceRuntimeInfo;
  /** The short tail a restart notice quotes, bounded from the same lines as `logTail`. */
  readonly notice: BoundedLogTail | undefined;
}
const failureRecords = new WeakMap<ServiceNotReadyError, ReadinessFailureRecord>();
export const readinessFailureRuntime = (error: ServiceNotReadyError) => failureRecords.get(error)?.runtime;
export const readinessFailureNotice = (error: ServiceNotReadyError) => failureRecords.get(error)?.notice;

export const failReadiness = Effect.fn("ServiceReadiness.fail")(function* (
  target: ReadinessTarget,
  evidence: {
    readonly reason: ServiceNotReadyError["reason"];
    readonly runtime?: ServiceRuntimeInfo | undefined;
    readonly attempts?: number;
    readonly lastStatus?: string | undefined;
    readonly replaced?: true;
  },
) {
  const redactor = yield* redactorForReadiness;
  const service = target.plan.services[target.service];
  const runtime = evidence.runtime;
  const terminal =
    (runtime?.status === "exited" || runtime?.status === "dead") &&
    runtime.containerId !== undefined &&
    runtime.lastStartedAt !== undefined
      ? { runtime, containerId: runtime.containerId, since: runtime.lastStartedAt }
      : undefined;
  const contract = service?.dataVersion;
  const tail = startupFailureLogLookback(terminal === undefined ? "newest" : "incarnation");
  const logTarget = { app: target.plan.id, plan: target.plan, service: target.service };
  const diagnose = evidence.reason === "healthcheck-failed" || evidence.reason === "healthcheck-timeout";
  const [listener, logEvidence] = yield* Effect.all(
    [
      diagnose && service !== undefined
        ? observeTcpListener(service, (command) =>
            target.provider.execStream(
              { app: target.plan.id, service: target.service, plan: target.plan },
              command,
            ),
          )
        : Effect.succeed(undefined),
      Stream.runCollect(
        terminal === undefined
          ? target.provider.logs(logTarget, { follow: false, tail })
          : target.provider.logs(
              // By name, a replacement's lines could answer for the container that stopped.
              { ...logTarget, containerId: terminal.containerId },
              { follow: false, tail, since: incarnationLogSince(terminal.since.getTime()), sources: [] },
            ),
      ).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (chunks) {
            if (chunks.length === 0) return undefined;
            // With `since`, display the same incarnation-filtered lines classification reads.
            const shown =
              terminal === undefined
                ? chunks.flatMap((chunk) => chunk.line.split("\n"))
                : startupFailureLogLines(chunks, terminal.since.getTime(), tail);
            const dataVersion =
              terminal !== undefined && contract !== undefined
                ? classifyDataVersionRefusal(contract, {
                    exitCode: terminal.runtime.exitCode,
                    lines: shown,
                  })
                : undefined;
            const current =
              dataVersion === undefined
                ? undefined
                : yield* target.provider
                    .inspect({ ...logTarget, plan: target.plan })
                    .pipe(Effect.catch(() => Effect.succeed(undefined)));
            const sameIncarnation =
              current !== undefined &&
              terminal !== undefined &&
              confirmSameIncarnation(serviceIncarnation(terminal.runtime), serviceIncarnation(current)) &&
              current.status === terminal.runtime.status &&
              current.exitCode === terminal.runtime.exitCode;
            return {
              tail:
                shown.length === 0
                  ? undefined
                  : {
                      service: String(target.service),
                      ...redactedLogTail(shown, redactor, SERVICE_LOG_TAIL_REPORT),
                      ...(evidence.runtime?.exitCode === undefined
                        ? {}
                        : { exitCode: evidence.runtime.exitCode }),
                      ...(evidence.reason === "healthcheck-timeout" ? { timedOut: true } : {}),
                    },
              notice: redactedLogTail(shown, redactor, SERVICE_LOG_TAIL_NOTICE),
              findings: startLogFindings(service, runtime?.exitCode, shown),
              dataVersion: sameIncarnation ? dataVersion : undefined,
            };
          }),
        ),
        Effect.timeout(Duration.seconds(4)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(undefined),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  const error = serviceNotReady(target, redactor, {
    reason: evidence.reason,
    state: runtime?.status,
    exitCode: runtime?.exitCode,
    attempts: evidence.attempts,
    lastStatus: evidence.lastStatus,
    replaced: evidence.replaced,
    listener,
    dataVersion: logEvidence?.dataVersion,
    logTail: logEvidence?.tail,
    ...logEvidence?.findings,
  });
  if (evidence.runtime !== undefined)
    failureRecords.set(error, { runtime: evidence.runtime, notice: logEvidence?.notice });
  return yield* Effect.fail(error);
});

export const inspectReadinessRuntime = Effect.fn("ServiceReadiness.inspect")(function* (
  target: ReadinessTarget,
) {
  return yield* target.provider
    .inspect({ app: target.plan.id, plan: target.plan, service: target.service })
    .pipe(
      Effect.catch((error) => failReadiness(target, { reason: "inspect-failed", lastStatus: error.message })),
    );
});

/** Best-effort observation used only as failure evidence; an inspection failure leaves the primary verdict intact. */
export const observeReadinessRuntime = Effect.fn("ServiceReadiness.observeEvidence")(function* (
  target: ReadinessTarget,
) {
  return yield* target.provider
    .inspect({ app: target.plan.id, plan: target.plan, service: target.service })
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
});

export const guardServiceRunning = Effect.fn("ServiceReadiness.guardRunning")(function* (
  target: ReadinessTarget,
  runtime: ServiceRuntimeInfo,
  initial?: ServiceRuntimeInfo,
) {
  const running = runtime.status === "running";
  const job = completionIntentServices(target.plan).has(String(target.service));
  if (initial !== undefined && readinessIncarnation(initial, runtime) !== "same")
    return yield* failReadinessIncarnation(target, runtime);
  if (!running && !(job && runtime.status === "exited" && runtime.exitCode === 0))
    return yield* failReadiness(target, {
      reason: "not-running",
      runtime,
    });
  return runtime;
});

export const readinessIncarnation = (initial: ServiceRuntimeInfo, observed: ServiceRuntimeInfo) =>
  compareIncarnations(serviceIncarnation(initial), serviceIncarnation(observed));

export const failReadinessIncarnation = (target: ReadinessTarget, runtime: ServiceRuntimeInfo) =>
  failReadiness(target, {
    reason: "not-running",
    runtime,
    lastStatus: "Container replaced or restarted during readiness.",
    replaced: true,
  });

export const inspectServiceRunning = (target: ReadinessTarget, initial?: ServiceRuntimeInfo) =>
  inspectReadinessRuntime(target).pipe(
    Effect.flatMap((runtime) => guardServiceRunning(target, runtime, initial)),
  );

export const inspectAppliedService = (target: ReadinessTarget) =>
  inspectReadinessRuntime(target).pipe(
    Effect.flatMap((runtime) =>
      isSupervisedTarget(target) ? Effect.succeed(runtime) : guardServiceRunning(target, runtime),
    ),
  );
