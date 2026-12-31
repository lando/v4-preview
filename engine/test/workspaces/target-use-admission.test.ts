import { expect, test } from "bun:test";
import {
  ProviderUnavailableError,
  ServiceNotReadyError,
  StateStoreError,
  WorkspaceNotStartedError,
} from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  ["run", "WorkspaceRunError"],
  ["exec", "WorkspaceExecError"],
  ["attach", "WorkspaceExecError"],
  ["preview", "WorkspacePreviewError"],
] as const)("refuses to dispatch %s on a stopped workspace", (kind, tag) =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const create = h.create("one");
    yield* h.run(create);
    const { scope, workspaceId, machine, name } = create;
    yield* h.run({ method: "stop", requestId: "stop-one", generation: 1, scope, workspaceId, machine, name });

    const error = yield* Effect.flip(
      h.target.withUse({ kind, origin: h.origin, scope, workspaceId }, () => Effect.succeed("dispatched")),
    );
    expect(error).toMatchObject({ _tag: tag, reason: "not-running" });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("ends and reaps a dispatched exec when the runtime stops", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const create = h.create("one");
    yield* h.run(create);
    const entered = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const exec = yield* Effect.forkScoped(
      Effect.flip(
        h.target.withUse(
          { kind: "exec", origin: h.origin, scope: h.scope, workspaceId: create.workspaceId },
          () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined).pipe(Effect.asVoid));
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
        ),
      ),
    );
    yield* Deferred.await(entered);

    h.running.delete(create.workspaceId);
    yield* TestClock.adjust("5 seconds");
    expect(yield* TestClock.withLive(Fiber.join(exec).pipe(Effect.timeout("1 second")))).toMatchObject({
      _tag: "WorkspaceUseEndedError",
      reason: "app-stopped",
    });
    expect(yield* Deferred.isDone(closed)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise));

const providerOffline = new ProviderUnavailableError({
  providerId: "test",
  operation: "observe",
  message: "The provider did not answer.",
  remediation: "Check the provider connection.",
});
const observeError = (reason: "io" | "path") =>
  new StateStoreError({ reason, operation: "observe", remediation: "Check workspace state." });

type Observation = ReturnType<WorkspaceLifecycleCapability["observe"]>;
const livePollCases: readonly {
  readonly probe: string;
  readonly inconclusive: Observation;
  readonly definitive: Observation;
  readonly ended: { readonly _tag: string; readonly reason: string };
}[] = [
  {
    probe: "unknown runtime",
    inconclusive: Effect.succeed({ runtime: "unknown" }),
    definitive: Effect.succeed({ runtime: "stopped", drained: false }),
    ended: { _tag: "WorkspaceUseEndedError", reason: "app-stopped" },
  },
  {
    probe: "provider unavailable",
    inconclusive: Effect.fail(providerOffline),
    definitive: Effect.succeed({ runtime: "absent", drained: true }),
    ended: { _tag: "WorkspaceUseEndedError", reason: "app-stopped" },
  },
  {
    probe: "state I/O failure",
    inconclusive: Effect.fail(observeError("io")),
    definitive: Effect.fail(observeError("path")),
    ended: { _tag: "StateStoreError", reason: "path" },
  },
];

test.each(livePollCases)("live exec survives $probe but still honors a definitive observation", (row) =>
  Effect.gen(function* () {
    let sample: Observation | undefined;
    const h = yield* fixture({ observe: () => sample });
    const create = h.create("one");
    yield* h.run(create);
    const entered = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const sampled = yield* Deferred.make<void>();
    const nextSample = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const exec = yield* Effect.forkScoped(
      Effect.flip(
        h.target.withUse(
          { kind: "exec", origin: h.origin, scope: h.scope, workspaceId: create.workspaceId },
          () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined).pipe(Effect.asVoid));
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
        ),
      ),
    );
    yield* Deferred.await(entered);
    sample = Deferred.succeed(sampled, undefined).pipe(Effect.andThen(row.inconclusive));
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.withLive(Deferred.await(sampled).pipe(Effect.timeout("1 second")));

    sample = Deferred.succeed(nextSample, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(row.definitive),
    );
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.withLive(Deferred.await(nextSample).pipe(Effect.timeout("1 second")));
    expect(yield* Deferred.isDone(closed)).toBe(false);
    yield* Deferred.succeed(release, undefined);
    const outcome = yield* TestClock.withLive(Fiber.join(exec).pipe(Effect.timeout("1 second")));
    expect(outcome).toMatchObject(row.ended);
    expect(yield* Deferred.isDone(closed)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);

const rejected = (reason: WorkspaceNotStartedError["reason"]) =>
  new WorkspaceNotStartedError({
    reason,
    message: "Cannot start use.",
    remediation: "Check workspace status.",
  });
const ownerFailure = new ServiceNotReadyError({
  app: "one",
  service: "app",
  providerId: "test",
  reason: "healthcheck-failed",
  message: "The app is not ready.",
  remediation: "Inspect the health check.",
});

test.each([
  ["run", rejected("approval-required"), "WorkspaceRunError", "approval-required"],
  ["attach", rejected("approval-required"), "WorkspaceExecError", "approval-required"],
  ["preview", rejected("approval-required"), "WorkspacePreviewError", "approval-required"],
  ["run", rejected("agent-not-permitted"), "WorkspaceRunError", "agent-not-permitted"],
  ["exec", rejected("agent-not-permitted"), "WorkspaceExecError", "agent-not-permitted"],
  ["preview", rejected("agent-not-permitted"), undefined, undefined],
  ["exec", rejected("start-failed"), undefined, undefined],
  ["exec", ownerFailure, undefined, undefined],
] as const)("projects only supported startup failures for %s (%p)", (kind, failure, tag, reason) =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const create = h.create("one");
    yield* h.run(create);
    const unexpected = () => Effect.die(new Error("Expected only workspace use checks."));
    const target = yield* makeWorkspaceTarget({
      lifecycle: {
        perform: unexpected,
        evidence: unexpected,
        resolveMaintenanceStop: unexpected,
        authorizeStart: unexpected,
        guardRemoval: unexpected,
        observe: () => Effect.succeed({ runtime: "running" }),
        authorizeUse: () => Effect.fail(failure),
      },
    }).pipe(Effect.provide(h.storeContext));

    const error = yield* Effect.flip(
      target.withUse({ kind, origin: h.origin, scope: h.scope, workspaceId: create.workspaceId }, () =>
        Effect.succeed("dispatched"),
      ),
    );
    if (tag === undefined) expect(error).toBe(failure);
    else expect(error).toMatchObject({ _tag: tag, reason });
  }).pipe(Effect.scoped, Effect.runPromise),
);
