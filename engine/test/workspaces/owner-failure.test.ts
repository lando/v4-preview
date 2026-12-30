import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import {
  type CommandResultOutcome,
  encodeCommandResult,
  failureOutcomeFromCause,
  identityRedactor,
  mergeFailure,
} from "@lando/sdk/command-result";
import { ProviderInternalError, ServiceNotReadyError } from "@lando/sdk/errors";
import { CommandResultEnvelope, WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Schema } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { create } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const diagnostic = new ServiceNotReadyError({
  app: "checkout",
  service: "app",
  providerId: "test",
  reason: "healthcheck-failed",
  message: "owner readiness diagnostic",
  remediation: "Inspect the app's logs.",
  logTail: { service: "app", lines: ["owner log diagnostic"], truncated: false },
});

const encodeFailure = (outcome: CommandResultOutcome) =>
  encodeCommandResult({
    command: "apps:workspace:create",
    resultSchema: WorkspaceReceipt,
    outcome,
    redactor: identityRedactor,
  });

test("a stopped activation encodes the live failure and receipt, then replays only the safe verdict", () =>
  Effect.gen(function* () {
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: "cleanup",
      message: "owner cleanup diagnostic",
      remediation: "Inspect the provider.",
      details: { text: "owner detail diagnostic" },
    });
    const h = yield* fixture({
      before: ({ entry }) =>
        entry.step === "activate"
          ? Effect.failCause(mergeFailure(Cause.fail(diagnostic), Cause.fail(cleanup), "rollback"))
          : Effect.void,
    });
    yield* Effect.promise(() => mkdir(h.repository.root));
    const client = yield* workspaceClient(h.repository.root).pipe(Effect.provide(h.storeContext));
    const live = yield* Effect.exit(client.mutate(create, (intent) => h.run(intent)));
    if (Exit.isSuccess(live)) throw new Error("Expected activation to fail.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.error).toBe(diagnostic);
    const [additional] = outcome.additionalErrors;
    expect(additional?.role).toBe("rollback");
    expect(additional?.error).toBe(cleanup);
    const receipt = receiptFromOwnerCause(live.cause);
    if (!receipt) throw new Error("Expected a receipt for the failed activation.");
    expect(receipt).toMatchObject({
      delivery: "settled",
      workspace: { state: "stopped" },
      completed: ["worktree", "clear-staging"],
    });
    const liveLine = yield* encodeFailure(outcome);
    const liveEnvelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(liveLine));
    expect(liveEnvelope.ok).toBe(false);
    expect(liveEnvelope.error).toEqual({
      _tag: "ServiceNotReadyError",
      app: diagnostic.app,
      service: diagnostic.service,
      providerId: diagnostic.providerId,
      reason: "healthcheck-failed",
      message: diagnostic.message,
      remediation: diagnostic.remediation,
      logTail: diagnostic.logTail,
      context: { receipt },
      additionalErrors: [
        {
          _tag: "ProviderInternalError",
          role: "rollback",
          providerId: cleanup.providerId,
          operation: cleanup.operation,
          message: cleanup.message,
          remediation: cleanup.remediation,
          details: cleanup.details,
        },
      ],
    });
    const recorded = yield* client.list;
    expect(recorded).toMatchObject([{ state: "stopped", workspaceId: receipt.workspaceId }]);
    expect(recorded[0]?.pendingRequests).toEqual([]);
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const disk = yield* Effect.promise(() => readFile(bucket.path, "utf8"));

    const reopened = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
    const replay = yield* Effect.exit(
      client.mutate({ method: "create", requestId: receipt.requestId }, (intent) =>
        reopened.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
      ),
    );
    if (Exit.isSuccess(replay)) throw new Error("Expected the activation failure to replay.");
    const line = yield* encodeFailure(failureOutcomeFromCause(replay.cause));
    const envelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(line));
    expect(envelope.ok).toBe(false);
    expect(envelope.error).toEqual({
      _tag: "ServiceNotReadyError",
      reason: "healthcheck-failed",
      message: expect.any(String),
      remediation: expect.any(String),
      context: { receipt },
    });
    for (const text of [
      diagnostic.message,
      diagnostic.remediation,
      "owner log diagnostic",
      cleanup.message,
      cleanup.remediation,
      "owner detail diagnostic",
    ]) {
      expect(disk).not.toContain(text);
      expect(line).not.toContain(text);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("the client refuses an owner receipt from a different request without learning it", () =>
  Effect.gen(function* () {
    const h = yield* fixture({
      before: ({ entry }) => (entry.step === "activate" ? Effect.fail(diagnostic) : Effect.void),
    });
    yield* Effect.promise(() => mkdir(h.repository.root));
    const client = yield* workspaceClient(h.repository.root).pipe(Effect.provide(h.storeContext));
    const reply = yield* Effect.flip(
      client.mutate(create, (intent) => h.run({ ...intent, requestId: "foreign-request" })),
    );
    expect(reply).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
    const recorded = yield* client.list;
    expect(recorded).toMatchObject([{ state: "pending", pendingRequests: [{ method: "create" }] }]);
    expect(recorded[0]?.pendingRequests[0]?.requestId).not.toBe("foreign-request");
  }).pipe(Effect.scoped, Effect.runPromise));
