import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import type {
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "../../src/workspaces/capabilities.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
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
  "does not dispatch exec after %s during authorization",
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

test("export refuses a workspace whose app was started outside Lando", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const { machine, name, scope, workspaceId } = h.create("one");
    yield* h.run(h.create("one"));
    yield* h.run({ machine, name, scope, workspaceId, method: "stop", generation: 1, requestId: "stop-one" });
    h.running.add(workspaceId);

    const exporting = h.target.withUse({ origin: h.origin, scope, workspaceId, kind: "export" }, () =>
      Effect.succeed("exported"),
    );

    expect(yield* Effect.result(exporting)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WorkspaceExportError", reason: "not-stopped" },
    });
    h.running.delete(workspaceId);
    expect(yield* exporting).toBe("exported");
  }).pipe(Effect.scoped, Effect.runPromise));
