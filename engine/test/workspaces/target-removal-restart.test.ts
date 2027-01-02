import { expect, test } from "bun:test";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { ProviderInternalError, StateStoreError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { primaryWorkspaceFailure, receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { fixture } from "./target-fixture.ts";

const interrupted = (operation: string) =>
  new StateStoreError({ reason: "io", operation, remediation: "Retry." });

const diagnostic = new ProviderInternalError({
  providerId: "test",
  operation: "stop",
  message: "Stop owner could not reach the runtime.",
  remediation: "Inspect the provider.",
});

test.each([
  "safe",
  "lost stop",
  "unapplied stop",
  "fenced stop",
  "unknown stop",
  "recreated",
  "owner failure",
] as const)("explicitly resumes a restarted removal with %s resources", (mode) =>
  Effect.runPromise(
    Effect.gen(function* () {
      let restarted = false;
      let pruneInterrupted = false;
      let siblingUnavailable = false;
      const effects: string[] = [];
      const stopTokens: string[] = [];
      const resolvedTokens: string[] = [];
      const stopStorage = interrupted("stop");
      let stopRunning = Effect.void;
      const h = yield* fixture({
        observe: ({ id }) =>
          siblingUnavailable && id === "unrelated" ? Effect.fail(interrupted("observe")) : undefined,
        ...(mode === "unknown stop" || mode === "fenced stop" ? { uncertainEvidenceFor: "stop" } : {}),
        ...(mode === "fenced stop"
          ? {
              resolveMaintenanceStop: ({ entry }) =>
                stopRunning.pipe(
                  Effect.map(() => {
                    resolvedTokens.push(entry.token);
                    effects.push("stop");
                    return { outcome: "complete", completed: { step: "stop" } } as const;
                  }),
                ),
            }
          : {}),
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (restarted && entry.step === "stop") {
              stopTokens.push(entry.token);
              if (stopTokens.length === 1) {
                if (mode === "owner failure") return yield* diagnostic;
                if (mode === "unapplied stop" || mode === "fenced stop") return yield* interrupted("stop");
              }
            }
            if (entry.step !== "prune" || pruneInterrupted) return;
            pruneInterrupted = true;
            return yield* interrupted("prune");
          }),
        after: ({ entry, workspace }) =>
          Effect.gen(function* () {
            if (workspace.id !== "one") return;
            effects.push(entry.step);
            if (restarted && entry.step === "stop" && (mode === "unknown stop" || mode === "lost stop")) {
              if (mode === "lost stop")
                return yield* Effect.failCause(
                  mergeFailure(Cause.fail(stopStorage), Cause.fail(diagnostic), "cleanup"),
                );
              return yield* stopStorage;
            }
          }),
        guards: ({ checkpoint }) =>
          restarted && mode === "recreated" && checkpoint?.completed.includes("destroy")
            ? Effect.fail(
                new WorkspaceRemoveRefusedError({
                  reason: "changed",
                  message: "The app no longer matches the destroy checkpoint.",
                  remediation: "Preserve the recreated resources.",
                }),
              )
            : Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) }),
      });
      if (mode === "unknown stop") yield* h.target.setBudget({ cpus: 4, memoryBytes: 16 * 1024 ** 3 });
      const create = h.create("one");
      const { machine, name, scope, workspaceId } = create;
      stopRunning = Effect.sync(() => void h.running.delete(workspaceId));
      const selection = { origin: h.origin, scope, workspaceId };
      const subject = { machine, name, scope, workspaceId };
      const remove = { ...subject, method: "remove", requestId: "remove-one", generation: 2 } as const;
      const dispatch = { origin: h.origin, intent: remove, digest: intentDigest(remove), resume: true };
      yield* h.run(create);
      yield* h.run({ ...subject, method: "stop", requestId: "stop-one", generation: 1 });
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", operation: "prune" },
      });
      effects.length = 0;
      restarted = true;
      h.running.add(workspaceId);

      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "not-stopped" },
      });
      for (const method of ["start", "stop", "remove"] as const) {
        const intent = { ...subject, method, requestId: `fresh-${method}`, generation: 3 } as const;
        expect(
          yield* Effect.result(h.target.mutate({ ...dispatch, intent, digest: intentDigest(intent) })),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-state" } });
      }
      yield* h.run({ ...h.create("unrelated"), cpus: 1 });
      siblingUnavailable = mode === "owner failure";
      expect(h.running.has(workspaceId)).toBe(true);
      effects.length = 0;

      const resume = h.target.mutate(dispatch);
      const attempted = yield* Effect.exit(resume);
      const resumed = Exit.isSuccess(attempted)
        ? { _tag: "Success", success: attempted.value }
        : { _tag: "Failure", failure: primaryWorkspaceFailure(attempted.cause) };

      if (["lost stop", "unapplied stop", "fenced stop", "unknown stop"].includes(mode)) {
        if (Exit.isSuccess(attempted))
          throw new Error("Expected the maintenance stop to lose storage access.");
        expect(receiptFromOwnerCause(attempted.cause)).toMatchObject({
          requestId: remove.requestId,
          delivery: "unfinished",
          completed: ["destroy"],
          next: [{ kind: "inspect" }],
        });
        expect(receiptFromOwnerCause(attempted.cause)?.workspace).toBeUndefined();
        if (mode === "lost stop") {
          const outcome = failureOutcomeFromCause(attempted.cause);
          expect(outcome.error).toBe(stopStorage);
          expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: diagnostic }]);
        }
      }

      if (mode !== "unknown stop" && mode !== "recreated") {
        if (mode !== "safe") {
          if (Exit.isSuccess(attempted)) throw new Error("Expected an interrupted maintenance stop.");
          if (mode === "owner failure") {
            expect(primaryWorkspaceFailure(attempted.cause)).toBe(diagnostic);
            expect(receiptFromOwnerCause(attempted.cause)).toMatchObject({
              requestId: "remove-one",
              delivery: "unfinished",
              completed: ["destroy"],
              workspace: { workspaceId, generation: 3, state: "partial" },
              warnings: ["reconcile-failed"],
              next: [{ kind: "inspect" }, { kind: "resume", flags: { request: remove.requestId } }],
            });
          } else {
            expect(resumed).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "StateStoreError", operation: "stop" },
            });
          }
          expect(yield* Effect.result(h.run(remove))).toMatchObject({
            _tag: "Failure",
            failure: { reason: "not-stopped" },
          });
        }
        const completed = mode === "safe" ? resumed : yield* Effect.result(resume);
        expect(completed).toMatchObject({
          _tag: "Success",
          success: {
            requestId: "remove-one",
            delivery: "settled",
            completed: ["destroy", "prune"],
          },
        });
        expect(effects).toEqual(["stop", "prune"]);
        expect(stopTokens).toHaveLength(mode === "unapplied stop" || mode === "owner failure" ? 2 : 1);
        expect(new Set(stopTokens).size).toBe(1);
        expect(resolvedTokens).toEqual(mode === "fenced stop" ? stopTokens : []);
        expect(h.checkouts.has(workspaceId)).toBe(false);
        return;
      }
      expect(effects).toEqual(["stop"]);
      expect(h.running.has(workspaceId)).toBe(false);
      expect(h.checkouts.has(workspaceId)).toBe(true);
      if (mode === "unknown stop") {
        expect(resumed).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", operation: "stop" },
        });
        expect(yield* Effect.result(h.run(remove))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "not-stopped" },
        });
        expect(yield* Effect.result(h.run({ ...h.create("needs-held-capacity"), cpus: 2 }))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "over-budget" },
        });
      } else {
        expect(resumed).toMatchObject({ _tag: "Failure", failure: { reason: "changed" } });
      }
      expect(yield* Effect.result(resume)).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: mode === "recreated" ? "changed" : "outcome-unknown",
          context: { receipt: { requestId: "remove-one", delivery: "unfinished", completed: ["destroy"] } },
        },
      });
      expect(effects).toEqual(["stop"]);
      const status = yield* h.target.status({ ...selection, method: "remove", requestId: "remove-one" });
      expect(status.pending).toMatchObject({ delivery: "unfinished", completed: ["destroy"] });
      expect(status.workspace?.generation).toBe(3);
      if (mode === "unknown stop") expect(status.workspace?.claim).toMatchObject({ cpus: 2 });
    }).pipe(Effect.scoped),
  ),
);
