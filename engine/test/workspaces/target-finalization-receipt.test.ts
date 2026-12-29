import { expect, test } from "bun:test";
import {
  annotateFailureRole,
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
} from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceSourceError, WorkspaceUnavailableError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receipt } from "../../src/workspaces/receipts.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  ["successful", "annotation"],
  ["successful", "typed receipt"],
  ["failed", "annotation"],
  ["failed", "typed receipt"],
] as const)("quarantine cleanup cannot replace a %s create body's receipt via %s", (body, injection) =>
  Effect.gen(function* () {
    const stepError = new WorkspaceSourceError({
      reason: "invalid-bundle",
      message: "The imported objects could not be materialized.",
      remediation: "Inspect the transfer.",
    });
    const cleanup = {
      reason: "invalid-bundle",
      message: "Quarantine cleanup failed.",
      remediation: "Inspect the quarantine.",
    } as const;
    const oid = "b".repeat(40);
    const host = yield* fixture({
      missingCommit: oid,
      before: ({ entry }) =>
        body === "failed" && entry.step === "worktree" ? Effect.fail(stepError) : Effect.void,
      quarantine: ({ intent, transfer }) => {
        const claimed = receipt(intent);
        const error = new WorkspaceSourceError({
          ...cleanup,
          ...(injection === "typed receipt" && { context: { receipt: claimed } }),
        });
        const cause = annotateFailureRole(Cause.die(error), "cleanup");
        return Effect.addFinalizer(() =>
          Effect.failCause(injection === "annotation" ? annotateWorkspaceReceipt(cause, claimed) : cause),
        ).pipe(Effect.as({ path: transfer.stage }));
      },
    });
    const intent = { ...host.create("one"), commit: oid, noTransfer: false };
    const result = yield* Effect.exit(
      host.target.mutate({
        origin: host.origin,
        intent,
        digest: intentDigest(intent),
        receive: () => Effect.succeed({ bytes: 1, sha256: "a".repeat(64) }),
      }),
    );
    if (Exit.isSuccess(result)) throw new Error("Expected the quarantine finalizer to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    const expected =
      body === "successful"
        ? {
            delivery: "settled",
            completed: ["import", "worktree", "clear-staging", "activate"],
            workspace: { state: "running" },
          }
        : { delivery: "unfinished", completed: ["import"], workspace: { state: "partial" } };
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.workspace).toMatchObject(expected.workspace);
    expect(status.pending).toMatchObject({ delivery: expected.delivery, completed: expected.completed });
    expect(outcome.workspaceReceipt).toMatchObject({ workspaceId: intent.workspaceId, ...expected });
    if (body === "successful") {
      expect(outcome.error).toMatchObject(cleanup);
      expect(outcome.additionalErrors).toEqual([]);
    } else {
      expect(outcome.error).toMatchObject({ reason: stepError.reason, message: stepError.message });
      expect(outcome.additionalErrors).toMatchObject([{ role: "cleanup", error: cleanup }]);
    }
    if (injection === "typed receipt") {
      const reportedCleanup = body === "successful" ? outcome.error : outcome.additionalErrors[0]?.error;
      expect(reportedCleanup).toBeInstanceOf(WorkspaceSourceError);
      expect(reportedCleanup).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
    }
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["refused", "settled", "invalid-bundle"],
  ["unavailable", "undelivered", undefined],
  ["unconfirmed", "unknown", undefined],
] as const)("quarantine cleanup preserves the %s pre-admission result", (body, delivery, recorded) =>
  Effect.gen(function* () {
    const refusal = new WorkspaceSourceError({
      reason: "invalid-bundle",
      message: "The imported bundle was refused.",
      remediation: "Inspect the source.",
    });
    const unavailable = new WorkspaceUnavailableError({
      reason: "prerequisite-missing",
      message: "The requested agent capability is unavailable.",
      remediation: "Install the required capability.",
    });
    const storage = new StateStoreError({
      reason: "io",
      operation: "resolve-agent",
      remediation: "Check storage.",
    });
    const failure = body === "refused" ? refusal : body === "unavailable" ? unavailable : storage;
    const cleanup = new Error("Quarantine cleanup failed.");
    const oid = "b".repeat(40);
    const host = yield* fixture({
      missingCommit: oid,
      resolveAgent: () => Effect.fail(failure),
      quarantine: ({ intent, transfer }) =>
        Effect.addFinalizer(() =>
          Effect.failCause(
            annotateWorkspaceReceipt(annotateFailureRole(Cause.die(cleanup), "cleanup"), receipt(intent)),
          ),
        ).pipe(Effect.as({ path: transfer.stage })),
    });
    const intent = { ...host.create("one"), commit: oid, noTransfer: false, agent: "coder" };
    const result = yield* Effect.exit(
      host.target.mutate({
        origin: host.origin,
        intent,
        digest: intentDigest(intent),
        receive: () => Effect.succeed({ bytes: 1, sha256: "a".repeat(64) }),
      }),
    );
    if (Exit.isSuccess(result)) throw new Error("Expected pre-admission to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toMatchObject({ _tag: failure._tag, reason: failure.reason });
    expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
    expect(outcome.workspaceReceipt).toMatchObject({ workspaceId: intent.workspaceId, delivery });
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.workspace).toBeUndefined();
    expect(status.pending).toMatchObject(
      recorded === undefined ? { delivery: "unknown" } : { delivery: "settled", outcome: recorded },
    );
  }).pipe(Effect.scoped, Effect.runPromise),
);
