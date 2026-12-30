import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { annotateFailureContext, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  WorkspaceAdmissionError,
  WorkspaceNotStartedError,
  WorkspaceUnavailableError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { failWithOwnerReceipt } from "../../src/workspaces/owner-failure.ts";
import { recoveryActions } from "../../src/workspaces/receipts.ts";
import { create, lost, onDisk, settled, succeed } from "./client-fixture.ts";

test(
  "a checkpoint without a snapshot fences later reservations at its base generation",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      yield* Effect.flip(client.mutate({ method: "stop", workspace: workspaceId }, lost));
      const pending = (yield* client.list)[0]?.pendingRequests[0];
      if (!pending) return yield* Effect.die("missing stop");
      yield* Effect.flip(
        client.mutate({ method: "stop", requestId: pending.requestId }, (intent) => {
          const { workspace, ...receipt } = settled(intent);
          return new WorkspaceUnavailableError({
            reason: "prerequisite-missing",
            message: "Lifecycle unavailable.",
            remediation: "Restore lifecycle.",
            context: { receipt: { ...receipt, delivery: "unfinished", completed: [] } },
          });
        }),
      );
      const reopened = yield* open();
      const start = yield* Effect.flip(reopened.mutate({ method: "start", workspace: workspaceId }, lost));
      expect(start).toMatchObject({
        context: { receipt: { delivery: "unknown", next: [{ kind: "inspect" }] } },
      });
      const stop = yield* Effect.flip(
        reopened.mutate({ method: "stop", requestId: pending.requestId }, lost),
      );
      expect(stop).toMatchObject({
        context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
      });
    }),
  ),
);

test(
  "an older refusal replay cannot restore a released same-generation claim",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const checkpoint = yield* client.mutate(create, (intent) =>
        Effect.succeed({
          ...settled(intent, {
            state: "partial",
            claim: {
              cpus: 1,
              memoryBytes: 256 * 1024 * 1024,
              enforcement: "advisory",
              enforcementReason: "provider-unsupported",
            },
          }),
          delivery: "unfinished",
        }),
      );
      const { workspaceId, workspace } = checkpoint;
      if (!workspace) return yield* Effect.die("missing checkpoint");
      yield* Effect.flip(client.mutate({ method: "start", workspace: workspaceId }, lost));
      const refusal = (yield* client.list)[0]?.pendingRequests.find(({ method }) => method === "start");
      if (!refusal) return yield* Effect.die("missing refusal");
      const { claim, ...released } = workspace;
      yield* client.status(
        workspaceId,
        () => Effect.succeed({ workspaceId, workspace: released, next: [] }),
        checkpoint.requestId,
      );
      const reopened = yield* open();
      expect(
        yield* Effect.flip(
          reopened.mutate(
            { method: "start", requestId: refusal.requestId },
            (intent) =>
              new WorkspaceAdmissionError({
                reason: "busy",
                message: "Activation was refused.",
                remediation: "Inspect the workspace.",
                context: { receipt: { ...settled(intent), workspace } },
              }),
          ),
        ),
      ).toMatchObject({ reason: "busy" });
      expect((yield* reopened.lookup(workspaceId)).info.claim).toBeUndefined();
    }),
  ),
);

test(
  "an unchanged annotation replaces a valid but older primary receipt",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const result = yield* Effect.exit(
        client.mutate(create, (intent) => {
          const receipt = { ...settled(intent, { state: "partial" }), delivery: "unfinished" as const };
          return failWithOwnerReceipt(
            Cause.fail(
              new WorkspaceNotStartedError({
                reason: "start-failed",
                message: "Activation failed.",
                remediation: "Inspect the checkpoint.",
                context: { receipt: { ...receipt, completed: ["checkout"] } },
              }),
            ),
            receipt,
          );
        }),
      );
      if (Exit.isSuccess(result)) return yield* Effect.die("expected mutation failure");
      const error = yield* Effect.flip(result);
      if (!(error instanceof WorkspaceNotStartedError)) return yield* Effect.die(error);
      expect(error.context?.receipt).toEqual(failureOutcomeFromCause(result.cause).workspaceReceipt);
    }),
  ),
);

test.each(["in flight", "stable", "new checkpoint", "retry in flight"] as const)(
  "a late partial checkpoint respects a concurrent %s observation",
  (observed) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const other = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        const late = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
          Effect.gen(function* () {
            const snapshot = settled(intent, {
              state:
                observed === "stable" ? "stopped" : observed === "new checkpoint" ? "partial" : "starting",
              headCommit: "b".repeat(40),
            });
            if (observed === "retry in flight")
              yield* Effect.flip(other.mutate({ method: "start", requestId: intent.requestId }, lost)).pipe(
                Effect.orDie,
              );
            yield* other.status(workspaceId, () =>
              Effect.succeed({
                workspaceId,
                ...(snapshot.workspace && { workspace: snapshot.workspace }),
                pending: {
                  method: intent.method,
                  requestId: intent.requestId,
                  delivery: "unfinished",
                },
                next: [],
              }),
            );
            return {
              ...settled(intent, { state: "partial", headCommit: "c".repeat(40), reason: "start-failed" }),
              delivery: "unfinished",
            };
          }),
        );
        expect(late.delivery).toBe("unfinished");
        expect(yield* other.list).toMatchObject([
          {
            state:
              observed === "stable" ? "stopped" : observed === "retry in flight" ? "starting" : "partial",
            headCommit: "b".repeat(40),
            pendingRequests: [{ requestId: late.requestId }],
            ...(observed === "in flight" && { reason: "start-failed" }),
          },
        ]);
        if (observed === "new checkpoint") expect((yield* other.list)[0]?.reason).toBeUndefined();
      }),
    )(),
);

test.each(["valid", "wrong request", "wrong workspace name", "wrong primary receipt"] as const)(
  "a %s failure receipt is handled safely when client observation cannot lock the ledger",
  (input) =>
    onDisk(({ open, path }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const cleanup = new ProviderInternalError({
          providerId: "test",
          operation: "cleanup",
          message: "Cleanup failed.",
          remediation: "Check provider.",
        });
        const reply = (intent: WorkspaceIntent) =>
          Effect.gen(function* () {
            const receipt = {
              ...settled(intent, {
                state: "partial",
                ...(input === "wrong workspace name" && { name: "foreign" }),
              }),
              ...(input === "wrong request" && { requestId: "foreign" }),
              delivery: "unfinished" as const,
              completed: ["checkout"],
              next: recoveryActions(intent),
            };
            const original = new WorkspaceNotStartedError({
              reason: "start-failed",
              message: "Activation failed.",
              remediation: "Check the runtime.",
              context: {
                receipt: input === "wrong primary receipt" ? { ...receipt, requestId: "foreign" } : receipt,
              },
            });
            yield* Effect.promise(async () => {
              await rm(`${path}.lck`, { force: true });
              await mkdir(`${path}.lck`);
            });
            const cause = annotateFailureContext(
              mergeFailure(Cause.fail(original), Cause.fail(cleanup), "rollback"),
              { phase: "activate" },
            );
            return yield* failWithOwnerReceipt(cause, receipt);
          });
        const result = yield* Effect.exit(client.mutate(create, reply));
        if (Exit.isSuccess(result)) return yield* Effect.die("expected mutation failure");
        const outcome = failureOutcomeFromCause(result.cause);
        if (input !== "valid") {
          expect(outcome.error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
          expect(outcome.workspaceReceipt).toBeUndefined();
          expect(outcome.additionalErrors).toEqual([]);
        } else {
          expect(outcome.error).toMatchObject({ _tag: "WorkspaceNotStartedError", reason: "start-failed" });
          expect(outcome.workspaceReceipt).toMatchObject({
            delivery: "unfinished",
            completed: ["checkout"],
            next: [{ kind: "inspect" }],
          });
          expect(outcome.error).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
          expect(outcome.failureContext).toEqual({ phase: "activate" });
          expect(outcome.additionalErrors).toHaveLength(2);
          expect(outcome.additionalErrors[0]).toEqual({ error: cleanup, role: "rollback" });
          expect(outcome.additionalErrors[1]).toMatchObject({
            error: { _tag: "StateStoreError", reason: "path", path: `${path}.lck` },
            role: "cleanup",
          });
          expect(outcome.workspaceReceipt?.requestId).toBe(
            (yield* client.list)[0]?.pendingRequests[0]?.requestId,
          );
        }
      }),
    )(),
);
