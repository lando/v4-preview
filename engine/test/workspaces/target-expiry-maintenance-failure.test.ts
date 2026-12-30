import { expect, test } from "bun:test";
import { annotateWorkspaceReceipt, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

test.each(["own stop dispatch", "sibling stop recovery"] as const)(
  "a failed expiry %s cannot attest to the active request's delivery",
  (phase) =>
    Effect.gen(function* () {
      const recovery = phase === "sibling stop recovery";
      const cleanup = new Error("Maintenance cleanup failed.");
      const stopped = new StateStoreError({
        operation: "stop",
        reason: "io",
        remediation: "Inspect storage.",
      });
      let failure: Cause.Cause<WorkspaceUncertainError> | undefined;
      const tokens: string[] = [];
      const resolved: string[] = [];
      const h = yield* fixture({
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== "stop") return;
            tokens.push(entry.token);
            if (recovery) return yield* stopped;
            if (failure !== undefined) return yield* Effect.failCause(failure);
          }),
        resolveMaintenanceStop: ({ entry }) =>
          Effect.gen(function* () {
            resolved.push(entry.token);
            if (failure !== undefined) return yield* Effect.failCause(failure);
            return { outcome: "unknown" };
          }),
      });
      const { workspaceId, name, scope, machine } = h.create("one");
      yield* h.run({ ...h.create("one"), ttlMs: 1000 });
      yield* TestClock.adjust("1 second");
      if (recovery) expect((yield* h.run(h.create("prepare"))).warnings).toEqual(["reconcile-failed"]);
      const intent = recovery
        ? h.create("other")
        : ({
            workspaceId,
            name,
            scope,
            machine,
            requestId: "start-one",
            method: "start",
            generation: 1,
          } as const);
      const forged: WorkspaceReceipt = {
        requestId: intent.requestId,
        workspaceId: intent.workspaceId,
        method: intent.method,
        machine,
        delivery: "settled",
        completed: recovery ? ["checkout", "activate"] : ["activate"],
        next: [],
      };
      const diagnostic = new WorkspaceUncertainError({
        reason: "timeout",
        message: "The maintenance owner lost its acknowledgement.",
        remediation: "Inspect the runtime.",
        ...(recovery ? {} : { context: { receipt: forged } }),
      });
      const cause = mergeFailure(Cause.fail(diagnostic), Cause.die(cleanup), "cleanup");
      failure = recovery ? annotateWorkspaceReceipt(cause, forged) : cause;

      const result = yield* Effect.exit(h.run(intent));

      expect(tokens).toHaveLength(1);
      expect(resolved).toEqual(recovery ? tokens : []);
      expect(yield* h.target.status({ workspaceId, scope, origin: h.origin })).toMatchObject({
        workspace: { state: "running", generation: 1, expired: true, claim: { cpus: 2 } },
      });
      expect(yield* h.target.status({ ...intent, origin: h.origin })).toMatchObject({
        pending: { delivery: "unknown" },
      });
      if (Exit.isSuccess(result)) throw new Error("Expected the maintenance failure.");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toBeInstanceOf(WorkspaceUncertainError);
      expect(outcome.error).toMatchObject({ reason: diagnostic.reason, message: diagnostic.message });
      expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery: "unknown",
        next: [{ kind: "inspect" }],
      });
      expect(outcome.workspaceReceipt?.completed).toBeUndefined();
      if (!recovery) expect(outcome.error).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);
