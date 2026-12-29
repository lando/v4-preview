import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import type { AppliedAppPlan, DependencyPlan } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape, ServiceReadiness } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { layer as readiness } from "../../src/operations/service-readiness.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, peer } from "./checkpoint-plan-fixture.ts";

const healthy = { service: alpha, condition: "service_healthy", required: true } as const;
const started = { service: beta, condition: "service_started", required: true } as const;
const completed = { service: alpha, condition: "service_completed_successfully", required: true } as const;
const probe = {
  kind: "command",
  command: ["true"],
  intervalSeconds: 0,
  retries: 1,
  timeoutSeconds: 3,
} as const;
const chain = { [peer]: started, [beta]: healthy };

const withDependencies = (
  plan: AppliedAppPlan,
  provider: RuntimeProviderShape,
  edges: Readonly<Record<string, DependencyPlan>>,
) =>
  Effect.updateService(RuntimeProviderRegistry, (registry) => ({
    ...registry,
    select: () => Effect.succeed(provider),
    resolveAppliedPlan: () =>
      Effect.succeed({
        ...plan,
        services: Object.fromEntries(
          Object.entries(plan.services).map(([key, service]) => {
            const edge = edges[service.name];
            return [key, { ...service, dependsOn: edge ? [edge] : [], readiness: probe }];
          }),
        ),
      }),
  }));

test.each([
  ["capture", true],
  ["restore", true],
  ["capture", false],
  ["restore", false],
] as const)(
  "%s orders holders across the dependency chain (middle service selected: %s)",
  (operation, includeMiddle) =>
    withApp(async ({ applied, provider, provide, capture, exports, runtimes }) => {
      const { suspend, resume } = provider;
      if (!suspend || !resume) throw new Error("The fixture needs exact container suspension.");
      const before = await runtimes();
      const transitions: string[] = [];
      const log = (entry: string) => Effect.sync(() => transitions.push(entry));
      const observed: RuntimeProviderShape = {
        ...provider,
        suspend: (target, id) => suspend(target, id).pipe(Effect.tap(log(`stop ${target.service}`))),
        resume: (target, id) => resume(target, id).pipe(Effect.tap(log(`start ${target.service}`))),
      };
      const check = Effect.provideService(ServiceReadiness, {
        wait: ({ services }) => Effect.forEach(services, (name) => log(`ready ${name}`), { discard: true }),
      });
      const dependencies = withDependencies(applied, observed, chain);

      const selection = includeMiddle ? {} : { services: [peer] };
      if (operation === "capture") {
        await Effect.runPromise(provide(createAppCheckpoint(selection).pipe(dependencies, check)));
      } else {
        const { id } = await capture();
        const restore = restoreAppCheckpoint({ reference: id, ...selection });
        await Effect.runPromise(provide(restore.pipe(dependencies, check)));
      }

      const stops = includeMiddle ? ["stop peer", "stop beta", "stop alpha"] : ["stop peer", "stop alpha"];
      const consumers = includeMiddle ? ["start beta", "start peer"] : ["start peer"];
      const ordered = [...stops, "start alpha", "ready alpha", ...consumers];
      expect(transitions.slice(0, ordered.length)).toEqual(ordered);
      const ready = includeMiddle ? ["ready beta", "ready peer"] : ["ready peer"];
      expect(transitions.slice(ordered.length).sort()).toEqual(ready);
      const writers = includeMiddle ? [[], []] : [[beta]];
      const duringExport = exports.map(({ running }) => running);
      expect(duringExport).toEqual(operation === "capture" ? writers : [[], [], ...writers]);
      expect(await runtimes()).toEqual(before);
    }),
);

test("an unmet required gate blocks the holder beyond an unselected service", () =>
  withApp(async ({ applied, provider, provide, faults, runtimes }) => {
    faults.notReady = true;
    const before = await runtimes();
    const dependencies = withDependencies(applied, provider, chain);
    const capture = createAppCheckpoint({ services: [peer] }).pipe(dependencies, Effect.flip);

    expect(await Effect.runPromise(provide(capture))).toMatchObject({ reason: "resume-failed" });
    const after = before.map((row) => (row.service === peer ? { ...row, status: "exited" as const } : row));
    expect(await runtimes()).toEqual(after);
  }));

test.each(["completion", "completion and health"] as const)(
  "a fast one-shot exit satisfies only completion when consumers require %s",
  (conditions) =>
    withApp(async ({ applied, provider, provide, runtimes, stop }) => {
      const { resume } = provider;
      if (!resume) throw new Error("The fixture needs exact container resume.");
      const job: RuntimeProviderShape = {
        ...provider,
        resume: (target, identity) =>
          resume(target, identity).pipe(
            Effect.tap(() => (target.service === alpha ? Effect.promise(() => stop(alpha)) : Effect.void)),
          ),
        inspect: (target) =>
          provider
            .inspect(target)
            .pipe(
              Effect.map((info) =>
                info.service === alpha && info.status === "exited" ? { ...info, exitCode: 0 } : info,
              ),
            ),
      };
      const capture = createAppCheckpoint().pipe(
        withDependencies(
          applied,
          job,
          conditions === "completion" ? { [beta]: completed } : { [beta]: completed, [peer]: healthy },
        ),
        Effect.provide(readiness),
      );

      if (conditions === "completion") await Effect.runPromise(provide(capture));
      else {
        const failure = await Effect.runPromise(provide(Effect.flip(capture)));
        expect(failure).toMatchObject({ reason: "resume-failed" });
      }

      expect(await runtimes()).toMatchObject([
        { service: alpha, status: "exited" },
        { service: peer, status: conditions === "completion" ? "running" : "exited" },
        { service: beta, status: "running" },
      ]);
    }),
);

test("a failed completion check does not satisfy a different consumer's healthy gate", () =>
  withApp(async ({ applied, provider, provide, runtimes, faults }) => {
    faults.notReady = true;
    const capture = createAppCheckpoint().pipe(
      withDependencies(applied, provider, { [beta]: completed, [peer]: healthy }),
    );

    const failure = await Effect.runPromise(provide(Effect.flip(capture)));

    expect(failure).toMatchObject({ reason: "resume-failed" });
    expect(await runtimes()).toMatchObject([
      { service: alpha, status: "running" },
      { service: peer, status: "exited" },
      { service: beta, status: "exited" },
    ]);
  }));

test.each(["resume", "readiness"] as const)(
  "a prerequisite %s failure blocks its required consumer but still restarts an optional one",
  (phase) =>
    withApp(async ({ applied, provider, provide, runtimes, faults, routes }) => {
      const before = await runtimes();
      if (phase === "resume") faults.resume = alpha;
      else faults.notReady = true;
      const dependencies = withDependencies(applied, provider, {
        [beta]: healthy,
        [peer]: { ...healthy, required: false },
      });

      const failure = await Effect.runPromise(provide(createAppCheckpoint().pipe(dependencies, Effect.flip)));

      expect(failure).toMatchObject({ reason: "resume-failed" });
      expect(await runtimes()).toEqual(
        before.map((runtime) =>
          runtime.service === beta || (phase === "resume" && runtime.service === alpha)
            ? { ...runtime, status: "exited" }
            : runtime,
        ),
      );
      expect((await routes()).map(({ service }) => service)).toEqual(phase === "resume" ? [] : [alpha]);
    }),
);

test.each(["success", "failure"] as const)(
  "cancelling a prerequisite probe preserves the checkpoint and the next restart's %s",
  (restart) =>
    withApp(async ({ applied, provider, provide, runtimes, list, faults, routes }) => {
      const before = await runtimes();
      if (restart === "failure") faults.resume = beta;
      const entered = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const capture = createAppCheckpoint().pipe(
        withDependencies(applied, provider, {
          [peer]: { ...started, condition: "service_healthy" },
          [beta]: healthy,
        }),
        Effect.provideService(ServiceReadiness, {
          wait: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        }),
      );
      const fiber = Effect.runFork(provide(capture));
      try {
        await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout("3 seconds")));
        expect(await runtimes()).toMatchObject([
          { service: alpha, status: "running" },
          { service: peer, status: "exited" },
          { service: beta, status: "exited" },
        ]);
        fiber.interruptUnsafe();
        const result = await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeout("1 second")));

        if (!Exit.isFailure(result)) throw new Error("Capture ignored interruption.");
        const failure = failureOutcomeFromCause(result.cause);
        const { checkpoints } = await list();
        expect(checkpoints).toHaveLength(1);
        const [saved] = checkpoints;
        if (saved === undefined) throw new Error("Lost the published checkpoint.");
        expect(failure.failureContext?.checkpointId).toBe(saved.id);
        if (restart === "success") {
          expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
          expect(await runtimes()).toEqual(before);
        } else {
          expect(Cause.hasInterrupts(result.cause)).toBe(true);
          expect(failure.error).toMatchObject({
            reason: "resume-failed",
            checkpointId: saved.id,
            cause: { cause: { operation: "resume" } },
          });
          expect(await runtimes()).toEqual(
            before.map((row) => (row.service === alpha ? row : { ...row, status: "exited" })),
          );
          expect((await routes()).map(({ service }) => service)).toEqual([alpha]);
        }
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await Effect.runPromise(Fiber.interrupt(fiber));
      }
    }),
);

test("a dependency cycle refuses the checkpoint before suspending any holder", () =>
  withApp(async ({ applied, provider, provide, faults, exports }) => {
    faults.denySuspend = true;
    const capture = createAppCheckpoint().pipe(
      withDependencies(applied, provider, { [alpha]: started, [beta]: healthy }),
    );

    const error = await Effect.runPromise(provide(Effect.flip(capture)));

    expect(error).toMatchObject({ _tag: "AppCheckpointConflictError", reason: "dependency-cycle" });
    expect(exports).toEqual([]);
  }));

test("a holder missing from the service index fails before any other container is suspended", () =>
  withApp(async ({ applied, provider, provide, faults, exports }) => {
    const services = Object.fromEntries(
      Object.values(applied.services).map((service) => [
        service.name === alpha ? "wrong" : service.name,
        service,
      ]),
    );
    faults.denySuspend = true;
    const capture = createAppCheckpoint().pipe(withDependencies({ ...applied, services }, provider, {}));

    const failure = await Effect.runPromise(provide(Effect.flip(capture)));

    expect(failure).toMatchObject({ _tag: "AppCheckpointConflictError", reason: "missing-holder" });
    expect(exports).toEqual([]);
  }));
