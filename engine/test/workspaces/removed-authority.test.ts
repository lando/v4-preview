import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { annotateWorkspaceReceipt, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { WorkspaceRemoveRefusedError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { receipt } from "../../src/workspaces/receipts.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { create, lost } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each(["live", "lost"] as const)(
  "a %s guard refusal cannot retire an existing workspace without a tombstone",
  (delivery) =>
    Effect.gen(function* () {
      const { scope, storeContext, repository, origin, run, worktrees } = yield* fixture({
        guards: () =>
          Effect.fail(
            new WorkspaceRequestError({
              reason: "removed",
              message: "The guard claims the workspace is gone.",
              remediation: "Check status.",
            }),
          ),
      });
      yield* Effect.promise(() => mkdir(repository.root));
      const open = workspaceClient(repository.root).pipe(Effect.provide(storeContext));
      const client = yield* open;
      const { workspaceId } = yield* client.mutate(create, (intent) => run(intent));
      yield* client.mutate({ method: "stop", workspace: workspaceId }, (intent) => run(intent));

      const error = yield* Effect.flip(
        client.mutate({ method: "remove", workspace: workspaceId }, (intent) => {
          const response = run(intent);
          return delivery === "live"
            ? response
            : response.pipe(
                Effect.catchTag("WorkspaceRequestError", lost),
                Effect.catchTag("WorkspaceMachineError", lost),
              );
        }),
      );
      const reopened = yield* open;
      const reader = yield* makeWorkspaceTarget({}).pipe(Effect.provide(storeContext));
      if (delivery === "lost") {
        expect(error).toMatchObject({ _tag: "WorkspaceUncertainError", reason: "response-lost" });
        const status = yield* reopened.status(workspaceId, (query) => reader.status({ ...query, origin }));
        expect({ pending: status.pending, workspaces: yield* reopened.list }).toMatchObject({
          pending: { method: "remove", delivery: "settled", outcome: "protocol" },
          workspaces: [{ workspaceId, state: "stopped", generation: 2 }],
        });
      }
      expect([...worktrees]).toEqual([workspaceId]);
      if (delivery === "live") {
        expect(yield* reopened.list).toMatchObject([{ workspaceId, state: "stopped", generation: 2 }]);
        expect(error).toMatchObject({
          _tag: "WorkspaceMachineError",
          reason: "protocol",
          context: { receipt: { workspaceId, delivery: "settled" } },
        });
      }
      expect(yield* reader.status({ origin, scope, workspaceId })).toMatchObject({
        workspace: { workspaceId, state: "stopped" },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["typed", "annotated", "recycled"] as const)(
  "a mixed reconciliation failure with a %s removal claim retains the workspace and cleanup diagnostic",
  (source) =>
    Effect.gen(function* () {
      let observation: ReturnType<WorkspaceLifecycleCapability["observe"]> | undefined;
      const host = yield* fixture({ observe: () => observation });
      yield* Effect.promise(() => mkdir(host.repository.root));
      const client = yield* workspaceClient(host.repository.root).pipe(Effect.provide(host.storeContext));
      const { workspaceId } = yield* client.mutate(create, (intent) => host.run(intent));
      yield* client.mutate({ method: "stop", workspace: workspaceId }, (intent) => host.run(intent));

      const recycled = yield* source === "recycled" ? retireOtherWorkspace(host) : Effect.succeed(undefined);
      const cleanup = new Error("The runtime observer failed to close.");
      const attempt = yield* Effect.exit(
        client.mutate({ method: "remove", workspace: workspaceId }, (intent) => {
          const claimed = receipt(intent);
          const diagnostic =
            recycled ??
            new WorkspaceRequestError({
              reason: "removed",
              message: "The observer claims the workspace is gone.",
              remediation: "Check status.",
              ...(source === "typed" ? { context: { receipt: claimed } } : {}),
            });
          const mixed = mergeFailure(Cause.fail(diagnostic), Cause.die(cleanup), "cleanup");
          observation = Effect.failCause(
            source === "typed" ? mixed : annotateWorkspaceReceipt(mixed, claimed),
          );
          return host.run(intent);
        }),
      );

      if (Exit.isSuccess(attempt)) throw new Error("Expected reconciliation to fail.");
      const outcome = failureOutcomeFromCause(attempt.cause);
      expect(outcome.error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
      expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
      expect(outcome.workspaceReceipt).toMatchObject({
        workspaceId,
        method: "remove",
        delivery: "unknown",
        next: [{ kind: "inspect" }],
      });
      if (source === "typed")
        expect(outcome.error).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
      expect(yield* client.list).toMatchObject([{ workspaceId, state: "stopped", generation: 2 }]);
      expect([...host.worktrees]).toEqual([workspaceId]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

const retireOtherWorkspace = Effect.fnUntraced(function* (host: Effect.Success<ReturnType<typeof fixture>>) {
  const create = host.create("other");
  const { workspaceId, name, machine, scope } = create;
  const subject = { workspaceId, name, machine, scope };
  yield* host.run(create);
  yield* host.run({ ...subject, method: "stop", generation: 1, requestId: "stop-other" });
  yield* host.run({ ...subject, method: "remove", generation: 2, requestId: "remove-other" });
  const gone = yield* Effect.flip(host.target.status({ ...subject, origin: host.origin }));
  if (!(gone instanceof WorkspaceRequestError) || gone.reason !== "removed") return yield* Effect.die(gone);
  return gone;
});

test("a late guard finalizer cannot add a removal claim to a settled refusal", () =>
  Effect.gen(function* () {
    const host = yield* fixture({
      guards: ({ intent }) =>
        Effect.addFinalizer(() =>
          Effect.die(
            new WorkspaceRequestError({
              reason: "removed",
              message: "The finalizer claims the workspace is gone.",
              remediation: "Check status.",
              context: { receipt: receipt(intent) },
            }),
          ),
        ).pipe(
          Effect.andThen(
            Effect.fail(
              new WorkspaceRemoveRefusedError({
                reason: "dirty",
                message: "The checkout is dirty.",
                remediation: "Save your work.",
              }),
            ),
          ),
        ),
    });
    const create = host.create("one");
    const { workspaceId, name, scope, machine } = create;
    const subject = { workspaceId, name, scope, machine };
    yield* host.run(create);
    yield* host.run({ ...subject, method: "stop", generation: 1, requestId: "stop-one" });
    const result = yield* Effect.exit(
      host.run({ ...subject, method: "remove", generation: 2, requestId: "remove-one" }),
    );

    if (Exit.isSuccess(result)) throw new Error("Expected a refusal with a finalizer failure.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toMatchObject({
      _tag: "WorkspaceRemoveRefusedError",
      reason: "dirty",
      context: { receipt: { workspaceId, delivery: "settled" } },
    });
    expect(outcome.additionalErrors).toMatchObject([
      { role: "cleanup", error: { _tag: "WorkspaceMachineError", reason: "protocol" } },
    ]);
    expect([...host.worktrees]).toEqual([workspaceId]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("status cannot report a recycled tombstone from an observer finalizer", () =>
  Effect.gen(function* () {
    let observation: ReturnType<WorkspaceLifecycleCapability["observe"]> | undefined;
    const host = yield* fixture({ observe: () => observation });
    const recycled = yield* retireOtherWorkspace(host);
    const intent = host.create("one");
    yield* host.run(intent);
    observation = Effect.addFinalizer(() => Effect.die(recycled)).pipe(Effect.as({ runtime: "running" }));

    const result = yield* Effect.exit(host.target.status({ ...intent, origin: host.origin }));
    if (Exit.isSuccess(result)) throw new Error("Expected the observation finalizer to fail.");
    expect(failureOutcomeFromCause(result.cause).error).toMatchObject({
      _tag: "WorkspaceMachineError",
      reason: "protocol",
    });
  }).pipe(Effect.scoped, Effect.runPromise));
