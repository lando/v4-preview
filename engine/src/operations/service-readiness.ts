import { runProbe } from "@lando/sdk/probe";
import type { AppPlanBase, ServiceName } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { ServiceReadiness } from "@lando/sdk/services";
import { Duration, Effect, Fiber, Layer, Ref, Result } from "effect";
import { recheckProjectExposure } from "../project-approval/exposure.ts";
import { captureHostProbeRunners } from "../subsystems/healthcheck/attempt.ts";
import { type HealthcheckRunner, makeHealthcheckRunner } from "../subsystems/healthcheck/runner-factory.ts";
import { readinessSupervisorBudgetMs } from "./service-readiness-budget.ts";
import { failReadiness, inspectReadinessRuntime, inspectServiceRunning } from "./service-readiness-error.ts";
import { makeReadinessProgress } from "./service-readiness-progress.ts";
import { makeServiceSupervision } from "./service-readiness-supervision.ts";
import { waitForService } from "./service-readiness-wait.ts";

export { inspectAppliedService, inspectServiceRunning } from "./service-readiness-error.ts";

export const waitForServiceReadiness = Effect.fn("ServiceReadiness.wait")(function* (options: {
  readonly provider: RuntimeProviderShape;
  readonly plan: AppPlanBase;
  readonly services: ReadonlyArray<ServiceName>;
  readonly signal?: AbortSignal;
  readonly runner?: HealthcheckRunner;
  readonly initial?: ReadonlyMap<string, ServiceRuntimeInfo>;
  readonly credentialUnready?: ReadonlySet<ServiceName> | undefined;
}) {
  yield* recheckProjectExposure(options.plan);
  const runner =
    options.runner ??
    makeHealthcheckRunner({
      exec: options.provider.exec,
      runners: yield* captureHostProbeRunners,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  const targets = yield* Effect.forEach(
    options.services,
    (service) =>
      Effect.gen(function* () {
        const target = { provider: options.provider, plan: options.plan, service };
        const initial = options.initial?.get(String(service)) ?? (yield* inspectReadinessRuntime(target));
        return { target, initial };
      }),
    { concurrency: "unbounded" },
  );
  const progress = yield* makeReadinessProgress(options.plan, options.services);
  const supervision = yield* makeServiceSupervision(targets);
  const work = Effect.gen(function* () {
    const rows = yield* Effect.forEach(
      targets,
      ({ target, initial }) => {
        const completion = supervision.completionFor(target);
        const waiting =
          completion === undefined
            ? waitForService({ mode: "readiness", target, initial, runner })
            : waitForService({ mode: "completion", target, initial, runner, completion });
        return supervision.wait(String(target.service), waiting).pipe(
          Effect.map((row) =>
            options.credentialUnready?.has(target.service) === true &&
            (row.state === "ready" || row.state === "running")
              ? { ...row, state: "unhealthy" as const }
              : row,
          ),
          Effect.tap(progress.complete),
        );
      },
      { concurrency: "unbounded" },
    );
    return yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const service = options.services.find((name) => String(name) === row.name);
          if (service === undefined) return yield* Effect.die("Readiness row has no service.");
          const finished = yield* supervision.finish(
            { provider: options.provider, plan: options.plan, service },
            row,
          );
          if (finished.state !== row.state) yield* progress.complete(finished);
          const { initial: _initial, ...result } = finished;
          return result;
        }),
      { concurrency: "unbounded" },
    );
  });
  const observe = Effect.forEach(
    targets,
    ({ target, initial }) =>
      Effect.gen(function* () {
        const observed = yield* Effect.result(inspectServiceRunning(target, initial));
        yield* supervision.observe({ target, initial }, observed);
      }),
    { concurrency: "unbounded", discard: true },
  );
  const first = targets[0];
  if (first === undefined) return [];
  const watch = Effect.gen(function* () {
    const last = yield* Ref.make<Result.Result<void, Effect.Error<typeof observe>>>(
      Result.succeed(undefined),
    );
    const budget = Math.max(
      120_000,
      ...targets.map(({ target }) => {
        const service = target.plan.services[target.service];
        return service === undefined ? 0 : readinessSupervisorBudgetMs(service);
      }),
    );
    yield* runProbe(
      {
        id: `readiness:${options.plan.id}:all-services`,
        policy: {
          maxAttempts: Math.ceil(budget / 250) + 1,
          delay: Duration.millis(250),
          timeout: Duration.millis(budget),
        },
        classify: { success: (value) => (value === true ? "green" : "red"), failure: () => "red" },
      },
      Effect.gen(function* () {
        const result = yield* Effect.result(observe);
        yield* Ref.set(last, result);
        return Result.isFailure(result);
      }),
    ).pipe(
      Effect.catchTag("ProbeError", (error) =>
        failReadiness(first.target, { reason: "not-running", lastStatus: error.message }),
      ),
    );
    const result = yield* Ref.get(last);
    return yield* Result.isFailure(result) ? Effect.fail(result.failure) : Effect.never;
  });
  const showing = yield* Effect.forkChild(progress.show);
  const barrier = Effect.raceFirst(work, watch).pipe(
    Effect.onExit((exit) => Fiber.interrupt(showing).pipe(Effect.andThen(progress.finish(exit)))),
  );
  const signal = options.signal;
  if (signal === undefined) return yield* barrier;
  return yield* Effect.raceFirst(
    barrier,
    Effect.callback<never>((resume) => {
      const abort = () => resume(Effect.interrupt);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      return Effect.sync(() => signal.removeEventListener("abort", abort));
    }),
  );
});

export const layer = Layer.succeed(ServiceReadiness, {
  wait: (options) => waitForServiceReadiness(options).pipe(Effect.asVoid),
});
