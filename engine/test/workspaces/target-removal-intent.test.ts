import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Clock, Effect } from "effect";
import type { RemovalGuard, StepCommand } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { confirmStep } from "../../src/workspaces/journal.ts";
import { type WorkspaceStep, openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

test.each(["confirmed destroy", "lost destroy acknowledgment"] as const)(
  "explicit removal retry uses the fresh inspection for the first prune after %s",
  (boundary) =>
    Effect.gen(function* () {
      const initialInspection = "a".repeat(64);
      const retryInspection = "b".repeat(64);
      const deletion: StepCommand<WorkspaceStep>[] = [];
      let resourcesAbsent = false;
      const lostAck = new StateStoreError({
        reason: "io",
        operation: "confirm-destroy",
        remediation: "Retry the removal.",
      });
      const h = yield* fixture({
        observe: () => (resourcesAbsent ? Effect.succeed({ runtime: "absent", drained: true }) : undefined),
        guards: () =>
          Effect.succeed({
            _tag: "Inspected",
            inspectionDigest: resourcesAbsent ? retryInspection : initialInspection,
          }),
        after: (command) => {
          if (command.entry.step === "prune") deletion.push(command);
          if (command.entry.step !== "destroy") return Effect.void;
          deletion.push(command);
          resourcesAbsent = true;
          return Effect.fail(lostAck);
        },
      });
      const create = h.create("one");
      const { machine, name, scope, workspaceId } = create;
      const workspace = { machine, name, scope, workspaceId };
      yield* h.run(create);
      yield* h.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });
      const remove = { ...workspace, method: "remove", requestId: "remove-one", generation: 2 } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", operation: "confirm-destroy" },
      });
      const [destroy] = deletion;
      if (destroy === undefined) throw new Error("Expected the destroy owner to run before the crash.");
      expect(destroy.entry).toMatchObject({ step: "destroy", guardDigest: initialInspection });

      if (boundary === "confirmed destroy") {
        // Save the acknowledgment, leaving the journal at the crash boundary before prune intent.
        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        yield* confirmStep(bucket, destroy.workspace, {
          entry: destroy.entry,
          completed: { step: "destroy" },
          now: yield* Clock.currentTimeMillis,
        });
      }

      const resumed = yield* Effect.result(
        h.target.mutate({ origin: h.origin, intent: remove, digest: intentDigest(remove), resume: true }),
      );

      expect(resumed).toMatchObject({
        _tag: "Success",
        success: {
          requestId: remove.requestId,
          delivery: "settled",
          completed: ["destroy", "prune", "clear-staging"],
        },
      });
      expect(deletion.map(({ entry }) => entry.step)).toEqual(["destroy", "prune"]);
      const prune = deletion[1];
      expect(prune).toMatchObject({
        entry: { guardDigest: retryInspection, token: expect.any(String) },
        removal: { _tag: "Inspected", inspectionDigest: retryInspection },
        workspace: { worktree: destroy.workspace.worktree },
      });
      expect(prune?.entry.token).not.toBe(destroy.entry.token);
      expect([...h.worktrees]).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["new inspection", "absent root", "pending intent"] as const)(
  "first destroy retry with %s never dispatches under changed authority",
  (boundary) =>
    Effect.gen(function* () {
      const initialInspection = "a".repeat(64);
      const retryInspection = "b".repeat(64);
      let guard: RemovalGuard = { _tag: "Inspected", inspectionDigest: initialInspection };
      const destroyInspections: (string | undefined)[] = [];
      const h = yield* fixture({
        guards: () => Effect.succeed(guard),
        before: ({ entry }) => {
          if (entry.step !== "destroy") return Effect.void;
          destroyInspections.push(entry.guardDigest);
          return entry.guardDigest === initialInspection
            ? Effect.fail(new StateStoreError({ reason: "io", operation: "destroy", remediation: "Retry." }))
            : Effect.void;
        },
      });
      const create = h.create("one");
      const { machine, name, scope, workspaceId } = create;
      const workspace = { machine, name, scope, workspaceId };
      yield* h.run(create);
      yield* h.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });
      const remove = { ...workspace, method: "remove", requestId: "remove-one", generation: 2 } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", operation: "destroy" },
      });
      if (boundary !== "pending intent") {
        // Rewind only the unapplied destroy intent to model a crash just after admission.
        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        yield* bucket.mutate((state) =>
          Effect.sync(() => {
            const request = state?.requests.find((row) => row.intent.requestId === remove.requestId);
            if (!state || request?.result.state !== "in-flight" || request.result.pending?.step !== "destroy")
              throw new Error("Expected the admitted removal with an unapplied destroy intent.");
            const { pending: _pending, ...result } = request.result;
            const requests = state.requests.map((row) => (row === request ? { ...request, result } : row));
            return { _tag: "Set" as const, value: { ...state, requests }, result: undefined };
          }),
        );
      }
      const absent = boundary === "absent root";
      if (absent) h.worktrees.delete(workspaceId);
      guard = absent
        ? { _tag: "Absent", proofDigest: "c".repeat(64) }
        : { _tag: "Inspected", inspectionDigest: retryInspection };

      const resumed = yield* Effect.result(
        h.target.mutate({ origin: h.origin, intent: remove, digest: intentDigest(remove), resume: true }),
      );

      expect(destroyInspections).toEqual([initialInspection]);
      expect([...h.worktrees]).toEqual(absent ? [] : [workspaceId]);
      if (boundary === "pending intent") {
        expect(resumed).toMatchObject({
          _tag: "Failure",
          failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
        });
        return;
      }
      expect(resumed).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "changed",
          context: { receipt: { delivery: "settled", completed: [], workspace: { state: "stopped" } } },
        },
      });
      expect(yield* h.run({ ...remove, requestId: "fresh-remove", generation: 3 })).toMatchObject({
        delivery: "settled",
        completed: absent ? ["clear-staging"] : ["destroy", "prune", "clear-staging"],
      });
      expect(destroyInspections).toEqual(absent ? [initialInspection] : [initialInspection, retryInspection]);
    }).pipe(Effect.scoped, Effect.runPromise),
);
