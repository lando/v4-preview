import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import type { CompletedStep, WorkspaceMutationError } from "@lando/engine/workspaces/capabilities";
import { workspaceClient } from "@lando/engine/workspaces/client";
import { type WorkspaceIntent, intentDigest } from "@lando/engine/workspaces/intent";
import { makeWorkspaceTarget } from "@lando/engine/workspaces/target";
import { encodeCommandResult, identityRedactor } from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceUnavailableError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { CommandResultEnvelope, WorkspaceReceipt } from "@lando/sdk/schema";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { create, lost } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const local = (settings?: Parameters<typeof fixture>[0]) =>
  Effect.gen(function* () {
    const effects: CompletedStep["step"][] = [];
    const { target, storeContext, repository, origin } = yield* fixture({
      ...settings,
      after: (command) =>
        Effect.sync(() => {
          effects.push(command.entry.step);
        }).pipe(Effect.andThen(settings?.after?.(command) ?? Effect.void)),
    });
    yield* Effect.promise(() => mkdir(repository.root));
    const open = workspaceClient(repository.root).pipe(Effect.provide(storeContext));
    const readOnly = makeWorkspaceTarget({}).pipe(Effect.provide(storeContext));
    const dispatch = (intent: WorkspaceIntent) =>
      target.mutate({ origin, intent, digest: intentDigest(intent) });
    const unavailable = (intent: WorkspaceIntent) =>
      readOnly.pipe(
        Effect.flatMap((reader) => reader.mutate({ origin, intent, digest: intentDigest(intent) })),
      );
    const recover = Effect.fnUntraced(function* (workspaceId: string) {
      const client = yield* open;
      // After restart, the target must answer from disk even without Git or lifecycle owners.
      const reader = yield* readOnly;
      const status = yield* client.status(workspaceId, (query) => reader.status({ ...query, origin }));
      return { client, status };
    });
    return { open, recover, dispatch, unavailable, effects, setBudget: target.setBudget };
  });

const lostReceipt = Effect.fnUntraced(function* (method: "create" | "remove", error: WorkspaceMutationError) {
  if (!(error instanceof WorkspaceUncertainError)) return yield* Effect.fail(error);
  const line = yield* encodeCommandResult({
    command: `apps:workspace:${method}`,
    resultSchema: WorkspaceReceipt,
    outcome: { _tag: "failure", error, additionalErrors: [] },
    redactor: identityRedactor,
  });
  const envelope = Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(line));
  const failure = Schema.decodeUnknownSync(WorkspaceUncertainError)(envelope.error);
  if (!failure.context) return yield* Effect.die(failure);
  expect(failure.reason).toBe("response-lost");
  expect(failure.context.receipt).toMatchObject({ method, delivery: "unknown" });
  return failure.context.receipt;
});

test("lost create and remove replies recover across client restarts without repeating work", () =>
  Effect.gen(function* () {
    const { open, recover, dispatch, effects } = yield* local();
    const dropReply = (intent: WorkspaceIntent) =>
      dispatch(intent).pipe(
        Effect.flatMap((receipt) => {
          expect(receipt.delivery).toBe("settled");
          return lost();
        }),
      );
    const client = yield* open;
    const { workspaceId, requestId } = yield* lostReceipt(
      "create",
      yield* Effect.flip(client.mutate(create, dropReply)),
    );
    expect(effects).toEqual(["checkout", "activate"]);
    const reopened = yield* open;
    const retry = { method: "create", requestId } as const;
    expect(yield* reopened.list).toMatchObject([{ workspaceId, state: "pending", pendingRequests: [retry] }]);
    const replay = yield* reopened.mutate(retry, dispatch);
    expect(replay).toMatchObject({
      workspaceId,
      requestId,
      delivery: "settled",
      workspace: { state: "running", commit: create.commit, generation: 1 },
    });
    const stop = yield* reopened.mutate({ method: "stop", workspace: workspaceId }, dispatch);
    expect(stop.workspace).toMatchObject({ state: "stopped", generation: 2 });

    const remove = yield* lostReceipt(
      "remove",
      yield* Effect.flip(reopened.mutate({ method: "remove", workspace: workspaceId }, dropReply)),
    );
    const completed: CompletedStep["step"][] = ["checkout", "activate", "stop", "destroy", "prune"];
    expect(effects).toEqual(completed);
    const { client: recovered, status } = yield* recover(remove.workspaceId);
    const resume = { method: "remove", requestId: remove.requestId } as const;
    expect(status.pending).toMatchObject({ ...resume, delivery: "settled", outcome: "success" });
    expect(yield* recovered.list).toEqual([]);
    expect(yield* recovered.mutate(resume, dispatch)).toMatchObject({
      ...resume,
      workspaceId,
      delivery: "settled",
    });
    expect(yield* Effect.flip(recovered.mutate(retry, dispatch))).toMatchObject({
      _tag: "WorkspaceRequestError",
      reason: "removed",
    });
    expect(yield* recovered.list).toEqual([]);
    expect(effects).toEqual(completed);
  }).pipe(Effect.scoped, Effect.runPromise));

test("status on a lost budget refusal frees the pending name for a smaller create", () =>
  Effect.gen(function* () {
    const { open, recover, dispatch, effects, setBudget } = yield* local();
    yield* setBudget({ cpus: 4, memoryBytes: 16 * 1024 ** 3 });
    const client = yield* open;
    const error = yield* Effect.flip(
      client.mutate({ ...create, cpus: 8 }, (intent) =>
        dispatch(intent).pipe(Effect.catchTag("WorkspaceAdmissionError", lost)),
      ),
    );
    const { workspaceId } = yield* lostReceipt("create", error);
    const { client: reopened, status } = yield* recover(workspaceId);
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "over-budget" });
    const next = yield* reopened.mutate(create, dispatch);
    expect(next.workspace).toMatchObject({ name: create.name, state: "running" });
    expect(effects).toEqual(["checkout", "activate"]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a create refused before admission cannot orphan a workspace by replaying its ID after upgrade", () =>
  Effect.gen(function* () {
    const { open, dispatch, unavailable, effects } = yield* local();
    const client = yield* open;
    const failure = yield* Effect.flip(client.mutate(create, unavailable));
    if (!(failure instanceof WorkspaceUnavailableError) || !failure.context)
      return yield* Effect.fail(failure);
    const { requestId, workspaceId } = failure.context.receipt;
    const reopened = yield* open;
    expect(yield* reopened.list).toEqual([]);

    const retry = yield* Effect.result(reopened.mutate({ method: "create", requestId }, dispatch));
    expect(retry).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-state" } });
    expect(effects).toEqual([]);
    expect(failure.context.receipt.delivery).toBe("undelivered");

    const finished = yield* reopened.mutate(create, dispatch);
    expect(finished.requestId).not.toBe(requestId);
    expect(finished.workspaceId).not.toBe(workspaceId);
    expect(yield* reopened.list).toMatchObject([
      { workspaceId: finished.workspaceId, name: create.name, state: "running" },
    ]);
    expect(effects).toEqual(["checkout", "activate"]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("unavailable responses cannot release a create after a concurrent retry has been dispatched", () =>
  Effect.gen(function* () {
    const { open, dispatch, unavailable } = yield* local();
    const client = yield* open;
    const entered = yield* Deferred.make<WorkspaceIntent>();
    const release = yield* Deferred.make<void>();
    const first = yield* Effect.forkScoped(
      Effect.flip(
        client.mutate(create, (intent) =>
          Deferred.succeed(entered, intent).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(unavailable(intent)),
          ),
        ),
      ),
    );
    const { requestId, workspaceId } = yield* Deferred.await(entered);
    const retry = { method: "create", requestId } as const;
    const reopened = yield* open;
    const failure = yield* Effect.flip(reopened.mutate(retry, unavailable));
    expect(failure).toMatchObject({
      _tag: "WorkspaceUnavailableError",
      context: { receipt: { delivery: "unknown" } },
    });
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(first)).toMatchObject({
      _tag: "WorkspaceUnavailableError",
      context: { receipt: { delivery: "unknown" } },
    });
    expect(yield* reopened.list).toMatchObject([{ workspaceId, state: "pending", pendingRequests: [retry] }]);
    expect(yield* reopened.mutate(retry, dispatch)).toMatchObject({ workspaceId, delivery: "settled" });
    expect(yield* reopened.list).toMatchObject([{ workspaceId, state: "running" }]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("missing upload support refuses create before admission", () =>
  Effect.gen(function* () {
    const commit = "b".repeat(40);
    const { open, dispatch, effects } = yield* local({ missingCommit: commit });
    const client = yield* open;
    const failure = yield* Effect.flip(client.mutate({ ...create, commit }, dispatch));
    expect(failure).toMatchObject({
      _tag: "WorkspaceUnavailableError",
      context: { receipt: { delivery: "undelivered" } },
    });
    expect(yield* client.list).toEqual([]);
    expect(effects).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a target without an owner still answers for a previously journaled create", () =>
  Effect.gen(function* () {
    const { open, dispatch, unavailable } = yield* local({
      after: ({ entry }) =>
        entry.step === "activate"
          ? Effect.fail(
              new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry later." }),
            )
          : Effect.void,
    });
    const client = yield* open;
    const { requestId, workspaceId } = yield* lostReceipt(
      "create",
      yield* Effect.flip(
        client.mutate(create, (intent) => dispatch(intent).pipe(Effect.catchTag("StateStoreError", lost))),
      ),
    );
    const retry = { method: "create", requestId } as const;
    const reopened = yield* open;
    expect(yield* Effect.flip(reopened.mutate(retry, unavailable))).toMatchObject({
      _tag: "WorkspaceUnavailableError",
      context: { receipt: { delivery: "unfinished", completed: ["checkout"] } },
    });
    expect(yield* reopened.list).toMatchObject([{ workspaceId, pendingRequests: [retry] }]);
  }).pipe(Effect.scoped, Effect.runPromise));
