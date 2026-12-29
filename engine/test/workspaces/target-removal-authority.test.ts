import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { annotateFailureRole, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { WorkspaceNotStartedError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

const removed = () =>
  new WorkspaceRequestError({
    reason: "removed",
    message: "The owner claims the workspace is gone.",
    remediation: "Check status.",
  });
const approval = () =>
  new WorkspaceNotStartedError({
    reason: "approval-required",
    message: "Approval is missing.",
    remediation: "Review the approval.",
  });

test.each(["operation", "cleanup only", "mixed"] as const)(
  "activation preserves failure roles without asserting removal for %s",
  (mode) =>
    Effect.gen(function* () {
      const original = approval();
      const failure = Cause.fail(removed());
      const cause =
        mode === "operation"
          ? failure
          : mode === "cleanup only"
            ? annotateFailureRole(failure, "cleanup")
            : mergeFailure(Cause.fail(original), failure, "cleanup");
      const host = yield* fixture({
        before: ({ entry }) => (entry.step === "activate" ? Effect.failCause(cause) : Effect.void),
      });
      const intent = host.create("one");
      const result = yield* Effect.exit(host.run(intent));
      if (Exit.isSuccess(result)) throw new Error("Expected the owner to fail activation.");

      const outcome = failureOutcomeFromCause(result.cause);
      const protocol = { _tag: "WorkspaceMachineError", reason: "protocol" };
      expect(outcome.error).toMatchObject(mode === "mixed" ? { reason: "approval-required" } : protocol);
      expect(outcome.additionalErrors).toMatchObject(
        mode === "mixed" ? [{ role: "cleanup", error: protocol }] : [],
      );
      const status = yield* host.target.status({ ...intent, origin: host.origin });
      expect(status.workspace).toMatchObject({
        workspaceId: intent.workspaceId,
        state: mode === "cleanup only" ? "partial" : "stopped",
      });
      expect(status.pending).toMatchObject(
        mode === "cleanup only"
          ? { delivery: "unfinished" }
          : { delivery: "settled", outcome: mode === "mixed" ? "approval-required" : "protocol" },
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["refused", "failed"] as const)(
  "the target refuses to serve a forged %s record that claims removal",
  (verdict) =>
    Effect.gen(function* () {
      const host = yield* fixture({
        before: ({ entry }) => (entry.step === "activate" ? Effect.fail(approval()) : Effect.void),
        probeSource: (_repository, commit) =>
          commit === "b".repeat(40) ? Effect.fail(approval()) : Effect.succeed({ objects: "present" }),
      });
      const intent =
        verdict === "failed" ? host.create("one") : { ...host.create("one"), commit: "b".repeat(40) };
      yield* Effect.flip(host.run(intent));
      const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(host.storeContext));
      const state = yield* bucket.get;
      const row = state?.requests[0];
      if (!state || row?.result.state !== "settled" || row.result.verdict !== verdict)
        throw new Error("Expected a genuine settled refusal or failure before replacing its reason.");
      const { result } = row;
      const failure = { tag: "request", reason: "removed" };
      const requests = [
        {
          ...row,
          result: {
            ...result,
            failure,
            receipt: {
              ...result.receipt,
              ...(result.receipt.workspace && {
                workspace: { ...result.receipt.workspace, reason: "removed" },
              }),
            },
          },
        },
      ];
      const workspaces = state.workspaces.map((item) => ({ ...item, reason: "removed" }));
      yield* Effect.promise(() =>
        writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...state, requests, workspaces } })),
      );

      expect(yield* Effect.result(host.target.status({ ...intent, origin: host.origin }))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "decode" },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);
