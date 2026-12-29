import { expect, test } from "bun:test";
import {
  annotateFailureRole,
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
  mergeFailure,
} from "@lando/sdk/command-result";
import { ServiceNotReadyError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Result } from "effect";
import { create, onDisk, settled, succeed } from "./client-fixture.ts";

test.each([
  "unfinished annotation",
  "foreign annotation",
  "unfinished typed receipt",
  "conflicting settled receipts",
] as const)("status cannot retire a workspace with %s", (fault) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const { requestId, method, machine } = yield* client.mutate(
        { method: "start", workspace: workspaceId },
        (intent) => Effect.succeed({ ...settled(intent, { state: "partial" }), delivery: "unfinished" }),
      );
      const receipt = {
        workspaceId,
        requestId,
        method,
        ...(machine && { machine }),
        delivery: "settled",
        next: [],
      } as const;
      const unfinished = { ...receipt, delivery: "unfinished" } as const;
      const annotations = {
        "unfinished annotation": unfinished,
        "foreign annotation": { ...receipt, requestId: "foreign" },
        "unfinished typed receipt": receipt,
        "conflicting settled receipts": { ...receipt, completed: ["remove-worktree"] },
      };
      const cause = Cause.fail(
        new WorkspaceRequestError({
          reason: "removed",
          message: "Removed.",
          remediation: "Inspect the workspace.",
          context: { receipt: fault === "unfinished typed receipt" ? unfinished : receipt },
        }),
      );
      const exit = yield* Effect.exit(
        client.status(
          workspaceId,
          () => Effect.failCause(annotateWorkspaceReceipt(cause, annotations[fault])),
          requestId,
        ),
      );

      const reopened = yield* open();
      const owned = yield* Effect.result(reopened.lookup(workspaceId));
      const status = yield* Effect.result(
        reopened.status(workspaceId, () => Effect.succeed({ workspaceId, next: [] }), requestId),
      );
      expect({
        owned: Result.isSuccess(owned) ? owned.success.info : owned.failure,
        pending: Result.isSuccess(status) ? status.success.pending : status.failure,
      }).toMatchObject({
        owned: { workspaceId, state: "partial" },
        pending: { requestId, method: "start", delivery: "unfinished" },
      });
      if (Exit.isSuccess(exit)) return yield* Effect.die("Expected the status reply to fail.");
      const failure = failureOutcomeFromCause(exit.cause);
      expect(failure.error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
      expect(failure.workspaceReceipt).toBeUndefined();
    }),
  )(),
);

test.each(["no receipt", "only an annotation", "matching receipts"] as const)(
  "status honors a tombstone with %s",
  (reply) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId, requestId, method, machine } = yield* client.mutate(create, succeed);
        const receipt = {
          workspaceId,
          requestId,
          method,
          ...(machine && { machine }),
          delivery: "settled",
          next: [],
        } as const;
        const cause = Cause.fail(
          new WorkspaceRequestError({
            reason: "removed",
            message: "Removed.",
            remediation: "Inspect the workspace.",
            ...(reply === "matching receipts" && { context: { receipt } }),
          }),
        );
        const error = yield* Effect.flip(
          client.status(
            workspaceId,
            () =>
              Effect.failCause(
                reply === "no receipt" ? cause : annotateWorkspaceReceipt(cause, { ...receipt }),
              ),
            requestId,
          ),
        );
        expect(error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "removed" });
        const reopened = yield* open();
        expect(yield* Effect.flip(reopened.lookup(workspaceId))).toMatchObject({
          _tag: "WorkspaceNotFoundError",
        });
      }),
    )(),
);

test.each(["matching", "invalid"] as const)(
  "status checks the %s annotation on an owner failure before projection",
  (annotation) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId, requestId, method } = yield* client.mutate(create, succeed);
        const receipt = { workspaceId, requestId, method, delivery: "settled", next: [] } as const;
        const ownerFailure = new ServiceNotReadyError({
          app: "checkout",
          service: "app",
          providerId: "test",
          reason: "healthcheck-failed",
          message: "The app did not become ready.",
          remediation: "Inspect the app's logs.",
        });
        const cleanup = new WorkspaceRequestError({
          reason: "removed",
          message: "Removed.",
          remediation: "Inspect the workspace.",
        });
        const cause = mergeFailure(Cause.fail(ownerFailure), Cause.fail(cleanup), "cleanup");
        const exit = yield* Effect.exit(
          client.status(
            workspaceId,
            () =>
              Effect.failCause(
                annotateWorkspaceReceipt(
                  cause,
                  annotation === "matching" ? receipt : { ...receipt, requestId: "!" },
                ),
              ),
            annotation === "matching" ? requestId : undefined,
          ),
        );
        if (Exit.isSuccess(exit)) return yield* Effect.die("Expected the status reply to fail.");
        const failure = failureOutcomeFromCause(exit.cause);
        if (annotation === "matching") {
          expect(failure.error).toBe(ownerFailure);
          expect(failure.workspaceReceipt).toEqual(receipt);
          expect(failure.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
        } else {
          expect(failure.error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
          expect(failure.workspaceReceipt).toBeUndefined();
        }
        const reopened = yield* open();
        expect((yield* reopened.lookup(workspaceId)).info).toMatchObject({ workspaceId, state: "running" });
      }),
    )(),
);

test.each(
  (["status", "mutate"] as const).flatMap((surface) =>
    (["cleanup", "rollback", "peer", "primary"] as const).map((role) => [surface, role] as const),
  ),
)("%s only retires on unscoped removal authority (%s)", (surface, role) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const started = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
        Effect.succeed({ ...settled(intent, { state: "partial" }), delivery: "unfinished" }),
      );
      const { requestId } = started;
      const removed = new WorkspaceRequestError({
        reason: "removed",
        message: "Removed.",
        remediation: "Inspect the workspace.",
        context: { receipt: { ...started, delivery: "settled", next: [] } },
      });
      const cleanup = new WorkspaceRequestError({
        reason: "invalid-state",
        message: "Cleanup failed.",
        remediation: "Inspect the workspace.",
      });
      const cause =
        role === "primary"
          ? mergeFailure(Cause.fail(removed), Cause.fail(cleanup), "cleanup")
          : annotateFailureRole(Cause.fail(removed), role);
      const reply = () => Effect.failCause(cause);
      const exit = yield* surface === "status"
        ? Effect.exit(client.status(workspaceId, reply, requestId))
        : Effect.exit(client.mutate({ method: "start", requestId }, reply));
      if (exit._tag === "Success") return yield* Effect.die("Expected the removal reply to fail.");
      const failure = failureOutcomeFromCause(exit.cause);
      const reopened = yield* open();
      const owned = yield* Effect.result(reopened.lookup(workspaceId));
      if (role === "primary") {
        expect(failure.error).toBe(removed);
        expect(failure.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
        expect(owned).toMatchObject({ failure: { _tag: "WorkspaceNotFoundError" } });
      } else {
        expect({
          error: failure.error,
          owned: Result.isSuccess(owned) ? owned.success.info : owned.failure,
        }).toMatchObject({
          error: { _tag: "WorkspaceMachineError", reason: "protocol" },
          owned: { workspaceId, state: "partial" },
        });
        const status = yield* reopened.status(
          workspaceId,
          () => Effect.succeed({ workspaceId, next: [] }),
          requestId,
        );
        expect(status.pending).toMatchObject({ requestId, method: "start", delivery: "unfinished" });
      }
    }),
  )(),
);
