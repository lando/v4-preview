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

const bothSurfaces = [
  "unfinished annotation",
  "foreign annotation",
  "unfinished typed receipt",
  "conflicting settled receipts",
  "malformed typed receipt",
  "malformed annotation",
  "matching receipts",
  "only an annotation",
  "cleanup",
  "rollback",
  "peer",
  "unscoped primary",
] as const;

test.each([
  ...bothSurfaces.flatMap((reply) =>
    (["status", "mutate"] as const).map((surface) => [surface, reply] as const),
  ),
  ["status", "no receipt"] as const,
  ["mutate", "revised owner guidance"] as const,
])("%s handles removal proof with %s", (surface, reply) =>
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
      const revised = reply === "revised owner guidance";
      const typed = reply === "unfinished typed receipt" || revised ? unfinished : receipt;
      const failure = new WorkspaceRequestError({
        reason: revised ? "invalid-state" : "removed",
        message: "Request failed.",
        remediation: "Inspect the workspace.",
        ...(reply !== "no receipt" && reply !== "only an annotation" && { context: { receipt: typed } }),
      });
      const cleanup = new WorkspaceRequestError({
        reason: "invalid-state",
        message: "Cleanup failed.",
        remediation: "Inspect the workspace.",
      });
      const annotated =
        reply === "unfinished annotation"
          ? unfinished
          : reply === "foreign annotation"
            ? { ...receipt, requestId: "foreign" }
            : reply === "conflicting settled receipts"
              ? { ...receipt, completed: ["remove-worktree"] }
              : revised
                ? ({
                    ...unfinished,
                    next: [
                      {
                        kind: "inspect",
                        id: "apps:workspace:status",
                        args: { workspace: workspaceId },
                        flags: {},
                        on: "client",
                        reason: "learn-outcome",
                      },
                    ],
                  } as const)
                : { ...receipt };
      // Deliberately bypass constructor validation to model a dispatch adapter returning malformed data.
      if (reply === "malformed typed receipt") {
        Object.defineProperty(failure, "context", { value: { receipt: "malformed" } });
      }
      if (reply === "malformed annotation") Object.defineProperty(annotated, "next", { value: null });
      const raw = Cause.fail(failure);
      const cause =
        reply === "cleanup" || reply === "rollback" || reply === "peer"
          ? annotateFailureRole(raw, reply)
          : reply === "unscoped primary"
            ? mergeFailure(raw, Cause.fail(cleanup), "cleanup")
            : reply === "no receipt"
              ? raw
              : annotateWorkspaceReceipt(raw, annotated);
      const dispatch = () => Effect.failCause(cause);
      const exit = yield* surface === "status"
        ? Effect.exit(client.status(workspaceId, dispatch, requestId))
        : Effect.exit(client.mutate({ method: "start", requestId }, dispatch));

      const reopened = yield* open();
      const owned = yield* Effect.result(reopened.lookup(workspaceId));
      const named = yield* Effect.result(reopened.lookup(create.name));
      if (exit._tag === "Success") return yield* Effect.die("Expected the controller reply to fail.");
      const outcome = failureOutcomeFromCause(exit.cause);
      if (
        reply === "matching receipts" ||
        reply === "only an annotation" ||
        reply === "no receipt" ||
        reply === "unscoped primary"
      ) {
        expect(outcome.error).toMatchObject({ _tag: "WorkspaceRequestError", reason: "removed" });
        if (reply === "unscoped primary") {
          expect(outcome.error).toBe(failure);
          expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
        }
        expect(owned).toMatchObject({ failure: { _tag: "WorkspaceNotFoundError" } });
        expect(named).toMatchObject({ failure: { _tag: "WorkspaceNotFoundError" } });
        return;
      }
      const status = yield* Effect.result(
        reopened.status(workspaceId, () => Effect.succeed({ workspaceId, next: [] }), requestId),
      );
      expect({
        owned: Result.isSuccess(owned) ? owned.success.info : owned.failure,
        named: Result.isSuccess(named) ? named.success.info : named.failure,
        pending: Result.isSuccess(status) ? status.success.pending : status.failure,
      }).toMatchObject({
        owned: { workspaceId, state: "partial" },
        named: { workspaceId, name: create.name },
        pending: { requestId, method: "start", delivery: "unfinished" },
      });
      expect(outcome.error).toMatchObject(
        revised
          ? { _tag: "WorkspaceRequestError", reason: "invalid-state" }
          : { _tag: "WorkspaceMachineError", reason: "protocol" },
      );
      expect(outcome.workspaceReceipt).toEqual(revised ? annotated : undefined);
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
