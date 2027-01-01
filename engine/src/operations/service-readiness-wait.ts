import type { ServiceNotReadyError } from "@lando/sdk/errors";
import { effectiveReadiness } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Clock, DateTime, Duration, Effect } from "effect";
import { admissionAwareResult } from "../lifecycle/failure-compensation.ts";
import type { HealthcheckRunner } from "../subsystems/healthcheck/runner-factory.ts";
import { reconcileReadinessState } from "./connection-state.ts";
import {
  type ReadinessTarget,
  failReadiness,
  guardServiceRunning,
  inspectServiceRunning,
  observeReadinessRuntime,
  readinessIncarnation,
} from "./service-readiness-error.ts";
import { runningOrRestartExpected } from "./service-readiness-supervision.ts";

interface WaitForServiceBase {
  readonly target: ReadinessTarget;
  readonly initial: ServiceRuntimeInfo;
  readonly runner: HealthcheckRunner;
}

export type WaitForServiceInput =
  | (WaitForServiceBase & { readonly mode: "readiness" })
  | (WaitForServiceBase & {
      readonly mode: "completion";
      readonly completion: Effect.Effect<ServiceRuntimeInfo, ServiceNotReadyError>;
    });

export const waitForService = Effect.fn("ServiceReadiness.waitForService")(function* (
  input: WaitForServiceInput,
) {
  const { target, initial, runner } = input;
  const service = target.plan.services[target.service];
  if (service === undefined) return yield* Effect.die("Readiness service is absent from the full plan.");
  yield* guardServiceRunning(target, initial);
  const job = input.mode === "completion";
  const readiness = effectiveReadiness(service);
  const healthcheck = job || readiness?.kind === "none" ? undefined : readiness;
  const started =
    initial.lastStartedAt === undefined
      ? yield* Clock.currentTimeMillis
      : DateTime.toEpochMillis(DateTime.makeUnsafe(initial.lastStartedAt));
  const inspect = inspectServiceRunning(target, initial);
  /** A probe can end before the exit watcher's next look, so the service's own exit outranks the probe's verdict. */
  const failHealthcheck = Effect.fnUntraced(function* (
    probe: Omit<Parameters<typeof failReadiness>[1], "runtime">,
  ) {
    const runtime = yield* observeReadinessRuntime(target);
    const stopped =
      runtime !== undefined &&
      readinessIncarnation(initial, runtime) === "same" &&
      !runningOrRestartExpected(service, runtime);
    return yield* failReadiness(target, stopped ? { reason: "not-running", runtime } : { ...probe, runtime });
  });
  const healthy =
    healthcheck === undefined
      ? undefined
      : Effect.gen(function* () {
          const result = yield* runner.run(healthcheck, target.plan.id, target.service, target.plan).pipe(
            // Check the entire cause before translating an ordinary probe failure.
            admissionAwareResult,
            Effect.flatMap(Effect.fromResult),
            Effect.catchTag("HealthcheckTimeoutError", (error) =>
              failHealthcheck({
                reason: "healthcheck-timeout",
                lastStatus: error.lastStatus,
                ...(typeof error.probe === "object" &&
                error.probe !== null &&
                typeof Reflect.get(error.probe, "attempts") === "number"
                  ? { attempts: Number(Reflect.get(error.probe, "attempts")) }
                  : {}),
              }),
            ),
            Effect.catchTag("HealthcheckError", (error) =>
              failHealthcheck({ reason: "healthcheck-failed", lastStatus: error.message }),
            ),
          );
          if (!result.healthy)
            return yield* failHealthcheck({
              reason: "healthcheck-failed",
              attempts: result.attempts,
              lastStatus: result.lastStatus,
            });
          return "ready" as const;
        });
  let state: "ready" | "completed" | "running";
  let completedRuntime: ServiceRuntimeInfo | undefined;
  if (healthy !== undefined) {
    state = yield* healthy;
  } else if (input.mode === "completion") {
    completedRuntime = yield* input.completion;
    state = "completed";
  } else {
    yield* Effect.sleep(
      Duration.millis(Math.min(2_000, Math.max(0, started + 2_000 - (yield* Clock.currentTimeMillis)))),
    );
    state = "running";
  }
  const runtime = completedRuntime ?? (yield* inspect);
  return { name: String(service.name), state: reconcileReadinessState(state, runtime), runtime, initial };
});
