import { expect, test } from "bun:test";
import {
  FailureRoleAnnotation,
  annotateFailureRole,
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceSourceError, WorkspaceUnavailableError } from "@lando/sdk/errors";
import { Cause, Context, Effect, Exit, type Scope } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receipt } from "../../src/workspaces/receipts.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  ["successful", "annotation"],
  ["successful", "typed receipt"],
  ["failed", "annotation"],
  ["failed", "typed receipt"],
  ["failed", "rollback"],
] as const)("quarantine cleanup cannot replace a %s create body's receipt via %s", (body, injection) =>
  Effect.gen(function* () {
    const stepError = new WorkspaceSourceError({
      reason: "invalid-bundle",
      message: "The app's source could not be read.",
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
        body === "failed" && entry.step === "activate" ? Effect.fail(stepError) : Effect.void,
      // An app that isn't proven stopped keeps the failed create unfinished.
      observe: () => (body === "failed" ? Effect.succeed({ runtime: "unknown" }) : undefined),
      quarantine: ({ intent, transfer }) => {
        const claimed = receipt(intent);
        const error = new WorkspaceSourceError({
          ...cleanup,
          ...(injection === "typed receipt" && { context: { receipt: claimed } }),
        });
        const cause = Cause.die(error);
        return Effect.addFinalizer(() => {
          switch (injection) {
            case "annotation":
              return Effect.failCause(annotateWorkspaceReceipt(cause, claimed));
            case "typed receipt":
              return Effect.die(error);
            case "rollback":
              return Effect.failCause(annotateFailureRole(cause, "rollback"));
          }
        }).pipe(Effect.as({ path: transfer.stage }));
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
            completed: ["checkout", "activate"],
            workspace: { state: "running" },
          }
        : { delivery: "unfinished", completed: ["checkout"], workspace: { state: "partial" } };
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.workspace).toMatchObject(expected.workspace);
    expect(status.pending).toMatchObject({ delivery: expected.delivery, completed: expected.completed });
    expect(outcome.workspaceReceipt).toMatchObject({ workspaceId: intent.workspaceId, ...expected });
    if (body === "successful") {
      const primary = primaryFailureReason(result.cause);
      expect(primary && Context.getOrUndefined(Cause.reasonAnnotations(primary), FailureRoleAnnotation)).toBe(
        "cleanup",
      );
      expect(outcome.error).toMatchObject(cleanup);
      expect(outcome.additionalErrors).toEqual([]);
    } else {
      expect(outcome.error).toMatchObject({ reason: stepError.reason, message: stepError.message });
      expect(outcome.additionalErrors).toMatchObject([
        { role: injection === "rollback" ? "rollback" : "cleanup", error: cleanup },
      ]);
    }
    if (injection === "typed receipt") {
      const reportedCleanup = body === "successful" ? outcome.error : outcome.additionalErrors[0]?.error;
      expect(reportedCleanup).toBeInstanceOf(WorkspaceSourceError);
      expect(reportedCleanup).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
    }
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["before re-admission", "failed"],
  ["before re-admission", "successful"],
  ["during admitted work", "failed"],
  ["during admitted work", "successful"],
] as const)("interruption %s with %s cleanup preserves only confirmed progress", (phase, closing) =>
  Effect.gen(function* () {
    const resuming = phase === "before re-admission";
    const oid = "b".repeat(40);
    const cleanup = new Error("Quarantine cleanup failed after interruption.");
    let resumeCleanup: Effect.Effect<void, never, Scope.Scope> | undefined;
    let activateVisits = 0;
    let visitsBeforeResume = 0;
    const cleanupFor = (intent: Parameters<typeof receipt>[0]) =>
      Effect.addFinalizer(() =>
        closing === "successful"
          ? Effect.void
          : Effect.failCause(annotateWorkspaceReceipt(Cause.die(cleanup), receipt(intent))),
      );
    const host = yield* fixture({
      missingCommit: oid,
      before: ({ entry }) => {
        if (entry.step !== "activate") return Effect.void;
        activateVisits += 1;
        return Effect.interrupt;
      },
      quarantine: ({ intent, transfer }) =>
        (resuming ? Effect.void : cleanupFor(intent)).pipe(Effect.as({ path: transfer.stage })),
      resolveAgent: () => resumeCleanup?.pipe(Effect.andThen(Effect.interrupt)) ?? Effect.void,
    });
    const intent = { ...host.create("one"), commit: oid, noTransfer: false, agent: "coder" };
    const dispatch = {
      origin: host.origin,
      intent,
      digest: intentDigest(intent),
      receive: () => Effect.succeed({ bytes: 1, sha256: "a".repeat(64) }),
    };
    if (resuming) {
      yield* Effect.exit(host.target.mutate(dispatch));
      visitsBeforeResume = activateVisits;
      resumeCleanup = cleanupFor(intent);
    }
    const result = yield* Effect.exit(host.target.mutate({ ...dispatch, resume: resuming }));
    if (resuming) expect(visitsBeforeResume).toBe(1);
    expect(activateVisits - visitsBeforeResume).toBe(resuming ? 0 : 1);
    if (Exit.isSuccess(result)) throw new Error("Expected the create attempt to be interrupted.");
    const progress = { delivery: "unfinished", completed: ["checkout"] };
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.pending).toMatchObject(progress);
    expect(Cause.hasInterrupts(result.cause)).toBe(true);
    const outcome = failureOutcomeFromCause(result.cause);
    if (closing === "failed") {
      const primary = primaryFailureReason(result.cause);
      expect(primary && Context.getOrUndefined(Cause.reasonAnnotations(primary), FailureRoleAnnotation)).toBe(
        "cleanup",
      );
      expect(outcome.error).toBe(cleanup);
      expect(outcome.workspaceReceipt).toMatchObject({ requestId: intent.requestId, ...progress });
    } else {
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(outcome.workspaceReceipt).toBeUndefined();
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
          Effect.failCause(annotateWorkspaceReceipt(Cause.die(cleanup), receipt(intent))),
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
