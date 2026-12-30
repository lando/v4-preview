import { expect, test } from "bun:test";
import { StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import type {
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "../../src/workspaces/capabilities.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { makeTargetLocks } from "../../src/workspaces/target-locks.ts";
import { fixture } from "./target-fixture.ts";

const unexpected = () => Effect.die(new Error("Unexpected owner call during use admission."));
const lifecycle = (
  observe: WorkspaceLifecycleCapability["observe"],
  authorizeUse: WorkspaceLifecycleCapability["authorizeUse"] = unexpected,
): WorkspaceLifecycleCapability => ({
  observe,
  authorizeUse,
  authorizeStart: unexpected,
  perform: unexpected,
  evidence: unexpected,
  resolveMaintenanceStop: unexpected,
  guardRemoval: unexpected,
});

test.each(["runtime stop", "offer revocation"] as const)(
  "does not dispatch exec after %s during repository authorization",
  (change) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture();
      const offer = { label: "test-offer", generation: "first" };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 1,
        maxTransferBytes: 32 * 1024 ** 2,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const scope = { installationId: "client", projectId: "project", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const create = { ...h.create("one"), scope };
      yield* h.run(create, origin);
      let observation: WorkspaceObservation = { runtime: "running" };
      const target = yield* makeWorkspaceTarget({
        lifecycle: lifecycle(
          () => Effect.sync(() => observation),
          () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ check: Effect.succeed(true) }),
            ),
        ),
      }).pipe(Effect.provide(h.storeContext));

      const exec = yield* Effect.forkScoped(
        Effect.result(
          target.withUse({ origin, scope, workspaceId: create.workspaceId, kind: "exec" }, () =>
            Effect.succeed("dispatched"),
          ),
        ),
      );
      yield* Deferred.await(entered);
      if (change === "runtime stop") observation = { runtime: "stopped", drained: true };
      else yield* h.target.revokeOffer(offer.label);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(exec)).toMatchObject({
        _tag: "Failure",
        failure:
          change === "runtime stop"
            ? { _tag: "WorkspaceExecError", reason: "not-running" }
            : { _tag: "WorkspaceMachineError", denial: "revoked" },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("export rechecks quiescence after an exclusive repository writer", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const { machine, name, scope, workspaceId } = h.create("one");
    yield* h.run(h.create("one"));
    yield* h.run({ machine, name, scope, workspaceId, method: "stop", generation: 1, requestId: "stop-one" });
    const store = yield* StateStore.pipe(Effect.provide(h.storeContext));
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const held = yield* Deferred.make<void>();
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let observation: WorkspaceObservation = { runtime: "stopped", drained: true };
    const target = yield* makeWorkspaceTarget({
      lifecycle: lifecycle(() => Effect.sync(() => observation)),
      git: {
        perform: unexpected,
        evidence: unexpected,
        repository: unexpected,
        probeSource: unexpected,
        quarantine: unexpected,
        head: unexpected,
      },
    }).pipe(
      Effect.provideService(StateStore, {
        ...store,
        withLock: (key, body, options) =>
          (options?.mode === "shared" && options.wait === "operation"
            ? Deferred.succeed(waiting, undefined)
            : Effect.void
          ).pipe(Effect.andThen(store.withLock(key, body, options))),
      }),
    );
    const writer = yield* Effect.forkScoped(
      makeTargetLocks(store, bucket.path).repository(
        h.repository.commonDir,
        "exclusive",
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ),
    );
    yield* Deferred.await(held);
    const exporting = yield* Effect.forkScoped(
      Effect.result(
        target.withUse({ origin: h.origin, scope, workspaceId, kind: "export" }, () =>
          Effect.succeed("exported"),
        ),
      ),
    );
    yield* Deferred.await(waiting);
    observation = { runtime: "running" };
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(writer);
    expect(yield* Fiber.join(exporting)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkspaceExportError", reason: "not-stopped" },
    });
  }).pipe(Effect.scoped, Effect.runPromise));
