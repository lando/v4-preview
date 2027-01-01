import { startupLogsCommand } from "@lando/container-runtime/data-version-diagnostic";
import { completionIntentServices } from "@lando/container-runtime/dependency-gates";
import { isSupervisedService, restartVerdict } from "@lando/container-runtime/supervision";
import type { HealthcheckTargetUnsupportedError, ServiceNotReadyError } from "@lando/sdk/errors";
import type { LandoCommandWarning, ServicePlan } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Deferred, Duration, Effect, Option, Result } from "effect";
import type { AdmissionError } from "../execution/admission.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { ObservedService } from "./connection-collector.ts";
import { reconcileReadinessState } from "./connection-state.ts";
import {
  type ReadinessTarget,
  failReadiness,
  failReadinessIncarnation,
  inspectReadinessRuntime,
  inspectServiceRunning,
  isSupervisedTarget,
  readinessFailureNotice,
  readinessFailureRuntime,
  readinessIncarnation,
  redactorForReadiness,
} from "./service-readiness-error.ts";

const COMPLETION_WAIT_BUDGET_MS = 120_000;

const inspectSameIncarnation = (target: ReadinessTarget, initial: ServiceRuntimeInfo) =>
  inspectReadinessRuntime(target).pipe(
    Effect.flatMap((runtime) =>
      readinessIncarnation(initial, runtime) !== "different"
        ? Effect.succeed(runtime)
        : failReadinessIncarnation(target, runtime),
    ),
  );

/** True unless the observation shows an exit the planned restart policy does not bring back. */
export const runningOrRestartExpected = (service: ServicePlan, runtime: ServiceRuntimeInfo): boolean =>
  (runtime.status !== "exited" && runtime.status !== "dead") ||
  restartVerdict({ source: "planned", service, state: runtime.status, exitCode: runtime.exitCode }) ===
    "expected";

const inspectSupervisedRuntime = (target: ReadinessTarget, initial: ServiceRuntimeInfo) =>
  inspectSameIncarnation(target, initial).pipe(
    Effect.flatMap((runtime) => {
      const service = target.plan.services[target.service];
      if (service === undefined)
        return Effect.die("Supervised readiness service is absent from its full plan.");
      return runningOrRestartExpected(service, runtime)
        ? Effect.succeed(runtime)
        : failReadiness(target, { reason: "not-running", runtime });
    }),
  );

type ReadinessRow = ObservedService & { readonly initial: ServiceRuntimeInfo };
type RestartContext = Extract<LandoCommandWarning, { code: "LANDO_SERVICE_RESTARTING" }>["context"];
interface SupervisedActor {
  readonly target: ReadinessTarget;
  readonly initial: ServiceRuntimeInfo;
  readonly signal: Deferred.Deferred<ReadinessRow, ServiceNotReadyError>;
  publishing: boolean;
  row: ReadinessRow | undefined;
}

const warnRestarting = Effect.fn("ServiceReadiness.warnRestarting")(function* (
  error: ServiceNotReadyError,
  target: ReadinessTarget,
  restartCount: number | undefined,
) {
  const redactor = yield* redactorForReadiness;
  const logs = startupLogsCommand(target.plan, target.service);
  const tail = readinessFailureNotice(error)?.lines.join("\n") ?? "";
  const count = restartCount === undefined || restartCount === 0 ? "" : `; restart count ${restartCount}`;
  const message = redactor.redactString(
    `Supervised service ${error.service} is restarting (${error.reason})${error.exitCode === undefined ? "" : `; exit code ${error.exitCode}`}${count}.${error.lastStatus === undefined ? "" : ` ${error.lastStatus}`}${tail.length === 0 ? "" : `\n${tail}`}`,
  );
  yield* publishCommandWarnings([
    {
      code: "LANDO_SERVICE_RESTARTING",
      message,
      remediation: `Run \`${logs}\`.`,
      context: {
        service: error.service,
        reason: error.reason,
        ...(error.exitCode === undefined
          ? {}
          : ({ exitCode: String(error.exitCode) } satisfies Partial<RestartContext>)),
        ...(restartCount === undefined
          ? {}
          : ({ restartCount: String(restartCount) } satisfies Partial<RestartContext>)),
        ...(tail.length === 0 ? {} : ({ logTail: tail } satisfies Partial<RestartContext>)),
      },
    },
  ]);
});

export const makeServiceSupervision = Effect.fnUntraced(function* (
  targets: ReadonlyArray<{ readonly target: ReadinessTarget; readonly initial: ServiceRuntimeInfo }>,
) {
  const entries = yield* Effect.forEach(
    targets.filter(({ target }) => isSupervisedTarget(target)),
    ({ target, initial }) =>
      Effect.map(
        Deferred.make<ReadinessRow, ServiceNotReadyError>(),
        (signal): SupervisedActor => ({ target, initial, signal, publishing: false, row: undefined }),
      ),
  );
  const actors = new Map(entries.map((actor) => [String(actor.target.service), actor]));
  const completionSignals = new Map<string, Deferred.Deferred<ServiceRuntimeInfo, ServiceNotReadyError>>();
  const initialByName = new Map<string, ServiceRuntimeInfo>();
  const lastObserved = new Map<string, ServiceRuntimeInfo>();
  for (const { target, initial } of targets) {
    const name = String(target.service);
    initialByName.set(name, initial);
    lastObserved.set(name, initial);
    if (!completionIntentServices(target.plan).has(name)) continue;
    completionSignals.set(name, yield* Deferred.make<ServiceRuntimeInfo, ServiceNotReadyError>());
  }
  const settle = Effect.fnUntraced(function* (error: ServiceNotReadyError) {
    if (error.reason !== "not-running") return yield* Effect.fail(error);
    const actor = actors.get(error.service);
    if (actor === undefined) return yield* Effect.fail(error);
    const failed = readinessFailureRuntime(error);
    if (failed === undefined) return yield* Effect.fail(error);
    const incarnation = readinessIncarnation(actor.initial, failed);
    if (incarnation === "different") return yield* Effect.fail(error);
    const { status, exitCode } = failed;
    const observedExit = status === "exited" && exitCode !== undefined;
    const missedExit = status === "running" && incarnation === "restarted";
    if (status !== "restarting" && !observedExit && !missedExit) return yield* Effect.fail(error);
    const service = actor.target.plan.services[actor.target.service];
    if (service === undefined)
      return yield* Effect.die("Supervised readiness service is absent from its full plan.");
    const restartCountJumped =
      failed.restartCount !== undefined &&
      actor.initial.restartCount !== undefined &&
      failed.restartCount > actor.initial.restartCount;
    const restartExpected =
      (status === "running" && restartCountJumped && isSupervisedService(service)) ||
      restartVerdict({
        source: "planned",
        service,
        state: status === "restarting" ? "restarting" : "exited",
        exitCode,
      }) === "expected";
    if (!restartExpected) return yield* Effect.fail(error);
    if (actor.row !== undefined) return actor.row;
    if (actor.publishing) return yield* Deferred.await(actor.signal);
    actor.publishing = true;
    const runtime = yield* inspectSupervisedRuntime(actor.target, actor.initial).pipe(
      Effect.tapError((cause) => Deferred.fail(actor.signal, cause)),
    );
    const countIncreased =
      failed.restartCount !== undefined &&
      (actor.initial.restartCount === undefined
        ? failed.restartCount > 0
        : failed.restartCount > actor.initial.restartCount);
    const warnedRestartCount =
      failed.restartCount !== undefined && (!observedExit || countIncreased)
        ? failed.restartCount
        : undefined;
    yield* warnRestarting(error, actor.target, warnedRestartCount);
    const row: ReadinessRow = {
      name: String(service.name),
      state: "restarting",
      runtime,
      initial: actor.initial,
    };
    actor.row = row;
    yield* Deferred.succeed(actor.signal, row);
    return row;
  });
  const wait = <R>(
    name: string,
    effect: Effect.Effect<
      ReadinessRow,
      ServiceNotReadyError | HealthcheckTargetUnsupportedError | AdmissionError,
      R
    >,
  ) => {
    const actor = actors.get(name);
    return actor === undefined
      ? effect
      : Effect.raceFirst(
          effect.pipe(Effect.catchTag("ServiceNotReadyError", (error) => settle(error))),
          Deferred.await(actor.signal),
        );
  };
  const record = (
    name: string,
    initial: ServiceRuntimeInfo,
    observed: Result.Result<ServiceRuntimeInfo, ServiceNotReadyError>,
  ) => {
    const actor = actors.get(name);
    const completion = completionSignals.get(name);
    if (Result.isSuccess(observed)) {
      lastObserved.set(name, observed.success);
      return completion !== undefined &&
        observed.success.status === "exited" &&
        observed.success.exitCode === 0
        ? Deferred.succeed(completion, observed.success).pipe(Effect.asVoid)
        : Effect.void;
    }
    const error = observed.failure;
    lastObserved.set(name, readinessFailureRuntime(error) ?? lastObserved.get(name) ?? initial);
    if (completion !== undefined)
      return Deferred.fail(completion, error).pipe(Effect.andThen(Effect.fail(error)));
    return actor === undefined ? Effect.fail(error) : settle(error).pipe(Effect.asVoid);
  };
  /** One inspection per tick feeds supervision and completion; a settled row needs none. */
  const observe = ({
    target,
    initial,
  }: {
    readonly target: ReadinessTarget;
    readonly initial: ServiceRuntimeInfo;
  }) =>
    Effect.suspend(() => {
      const name = String(target.service);
      if (actors.get(name)?.row !== undefined) return Effect.void;
      return Effect.result(inspectServiceRunning(target, initial)).pipe(
        Effect.flatMap((observed) => record(name, initial, observed)),
      );
    });
  const completionFor = (target: ReadinessTarget) => {
    const name = String(target.service);
    const signal = completionSignals.get(name);
    if (signal === undefined) return undefined;
    return Effect.gen(function* () {
      const completed = yield* Deferred.await(signal).pipe(
        Effect.timeoutOption(Duration.millis(COMPLETION_WAIT_BUDGET_MS)),
      );
      if (Option.isSome(completed)) return completed.value;
      const runtime = lastObserved.get(name) ?? initialByName.get(name);
      if (runtime === undefined) return yield* Effect.die("Completion service has no observation.");
      return yield* failReadiness(target, { reason: "not-running", runtime });
    });
  };
  const finish = (target: ReadinessTarget, row: ReadinessRow) =>
    (row.state === "restarting"
      ? inspectSupervisedRuntime(target, row.initial)
      : inspectServiceRunning(target, row.initial)
    ).pipe(
      Effect.map((runtime) => ({ ...row, runtime, state: reconcileReadinessState(row.state, runtime) })),
      Effect.catchTag("ServiceNotReadyError", (error) =>
        row.state === "restarting" ? Effect.fail(error) : settle(error),
      ),
    );
  return { wait, observe, completionFor, finish };
});
