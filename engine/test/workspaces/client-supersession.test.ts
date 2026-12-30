import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { workspaceClient } from "@lando/engine/workspaces/client";
import type { WorkspaceIntent } from "@lando/engine/workspaces/intent";
import { ProviderInternalError, WorkspaceNotStartedError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { failWithOwnerReceipt, receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { recoveryActions } from "../../src/workspaces/receipts.ts";
import { create, lost, onDisk, settled, succeed } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { method: "create", generation: 1, drop: false },
  { method: "start", generation: 3, drop: false },
  { method: "create", generation: 1, drop: true },
] as const)("$method checkpoint followed by stop (reply lost: $drop)", ({ method, generation, drop }) =>
  Effect.gen(function* () {
    const { target, run, storeContext, repository, origin } = yield* fixture({
      after: ({ workspace, entry }) =>
        entry.step === "activate" && workspace.generation === generation
          ? Effect.fail(
              new WorkspaceNotStartedError({
                reason: "start-failed",
                message: "Activation did not finish.",
                remediation: "Inspect the checkpoint.",
              }),
            )
          : Effect.void,
    });
    yield* Effect.promise(() => mkdir(repository.root));
    const open = workspaceClient(repository.root).pipe(Effect.provide(storeContext));
    const dispatch = (intent: WorkspaceIntent) => run(intent, origin);
    const client = yield* open;
    if (method === "start") {
      const { workspaceId } = yield* client.mutate(create, dispatch);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, dispatch);
    }
    const activation = yield* Effect.flip(
      client.mutate(method === "create" ? create : { method, workspace: create.name }, dispatch),
    );
    expect(activation).toMatchObject({
      _tag: "WorkspaceNotStartedError",
      reason: "start-failed",
      context: {
        receipt: { delivery: "unfinished", workspace: { generation, state: "partial", claim: {} } },
      },
    });
    const {
      info: { workspaceId },
    } = yield* client.lookup(create.name);
    const checkpoint = (yield* client.list)[0]?.pendingRequests[0];
    if (!checkpoint) return yield* Effect.die("missing activation checkpoint");
    const read = (query: Omit<Parameters<typeof target.status>[0], "origin">) =>
      target.status({ ...query, origin });

    const stop = client.mutate({ method: "stop", workspace: workspaceId }, (intent) =>
      drop ? dispatch(intent).pipe(Effect.andThen(lost())) : dispatch(intent),
    );
    if (drop) {
      expect(yield* Effect.flip(stop)).toMatchObject({ reason: "response-lost" });
    } else {
      expect(yield* stop).toMatchObject({ workspace: { state: "stopped", generation: generation + 1 } });
    }
    const reopened = yield* open;
    const rows = yield* reopened.list;
    if (drop) {
      expect(rows).toHaveLength(1);
      expect(rows[0]?.pendingRequests).toMatchObject([checkpoint, { method: "stop" }]);
      expect((yield* reopened.status(workspaceId, read)).pending).toMatchObject({
        method: "stop",
        delivery: "settled",
        outcome: "success",
      });
    }
    const stopped = yield* reopened.list;
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ workspaceId, state: "stopped", generation: generation + 1 });
    expect(stopped[0]?.pendingRequests).toEqual([]);
    expect((yield* reopened.status(workspaceId, read, checkpoint.requestId)).pending).toMatchObject({
      ...checkpoint,
      delivery: "settled",
      outcome: "stale",
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["receipt", "failure", "owner", "lost"] as const)(
  "a delayed activation %s cannot resurrect pending work after a newer request",
  (reply) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const second = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        const owner = new ProviderInternalError({
          providerId: "test",
          operation: "activate",
          message: "Owner diagnostic",
          remediation: "Inspect the app's logs.",
        });
        const response = yield* Effect.exit(
          client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
            Effect.gen(function* () {
              const checkpoint = {
                ...settled(intent, { state: "partial" }),
                delivery: "unfinished",
                next: [
                  {
                    kind: "supersede",
                    id: "apps:workspace:start",
                    args: { workspace: workspaceId },
                    flags: {},
                    on: "client",
                    reason: "finish-partial",
                  },
                  {
                    kind: "supersede",
                    id: "apps:workspace:stop",
                    args: { workspace: workspaceId },
                    flags: {},
                    on: "client",
                    reason: "release-held-claim",
                  },
                  ...recoveryActions(intent),
                ],
              } as const;
              const pending = {
                requestId: intent.requestId,
                method: intent.method,
                delivery: "unfinished",
              } as const;
              yield* second.status(workspaceId, () =>
                Effect.succeed({
                  workspaceId,
                  ...(checkpoint.workspace && { workspace: checkpoint.workspace }),
                  ...(reply === "failure" && { pending }),
                  next: [],
                }),
              );
              yield* second.mutate({ method: "stop", workspace: workspaceId }, succeed).pipe(Effect.orDie);
              const unknown = yield* second.status(
                workspaceId,
                () => Effect.succeed({ workspaceId, next: [] }),
                intent.requestId,
              );
              if (reply === "failure") expect(unknown.pending).toBeUndefined();
              else
                expect(unknown.pending).toMatchObject({ requestId: intent.requestId, delivery: "unknown" });
              const restart = { method: "start", workspace: workspaceId } as const;
              if (reply === "failure") {
                yield* second.mutate(restart, succeed).pipe(Effect.orDie);
              } else {
                expect(yield* Effect.flip(second.mutate(restart, lost)).pipe(Effect.orDie)).toMatchObject({
                  reason: "response-lost",
                });
              }
              switch (reply) {
                case "receipt":
                  return checkpoint;
                case "failure":
                  return yield* new WorkspaceNotStartedError({
                    reason: "start-failed",
                    message: "Activation did not finish.",
                    remediation: "Inspect the checkpoint.",
                    context: { receipt: checkpoint },
                  });
                case "owner":
                  return yield* Effect.catchCause(Effect.fail(owner), (cause) =>
                    failWithOwnerReceipt(cause, checkpoint),
                  );
                case "lost":
                  return yield* lost();
              }
            }),
          ),
        );
        let old: WorkspaceReceipt | string | undefined;
        if (Exit.isSuccess(response)) {
          expect(reply).toBe("receipt");
          old = response.value;
        } else {
          const error = yield* Effect.flip(response);
          if (reply === "owner") expect(error).toBe(owner);
          else expect(error).toMatchObject({ reason: reply === "lost" ? "response-lost" : "start-failed" });
          old =
            receiptFromOwnerCause(response.cause) ??
            ("context" in error ? error.context?.receipt : undefined);
        }
        if (!old || typeof old === "string") return yield* Effect.die("missing delayed receipt");
        expect(old.delivery).toBe(reply === "lost" ? "unknown" : "settled");
        expect(old.next.map(({ kind }) => kind)).toEqual(reply === "lost" ? ["inspect"] : []);
        const rows = yield* client.list;
        expect(rows).toHaveLength(1);
        if (reply === "failure") {
          expect(rows[0]).toMatchObject({ state: "running", generation: 4, pendingRequests: [] });
        } else {
          const latest = { method: "start" };
          const markers = reply === "lost" ? [{ ...latest, requestId: old.requestId }, latest] : [latest];
          expect(rows[0]).toMatchObject({ state: "stopped", generation: 3, pendingRequests: markers });
          expect(rows[0]?.pendingRequests.at(-1)?.requestId).not.toBe(old.requestId);
        }
        const obsolete = yield* client.status(
          workspaceId,
          () => Effect.succeed({ workspaceId, next: [] }),
          old.requestId,
        );
        if (reply === "lost") expect(obsolete.pending?.delivery).toBe("unknown");
        else expect(obsolete.pending).toBeUndefined();
      }),
    )(),
);

test(
  "a delayed settlement cannot overwrite a newer same-generation observation",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const second = yield* open();
      const original = yield* client.mutate(create, succeed);
      const { workspaceId } = original;
      const start = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
        Effect.succeed({ ...settled(intent, { state: "partial" }), delivery: "unfinished" }),
      );
      const checkpoint = start.workspace;
      if (!checkpoint) return yield* Effect.die("missing workspace snapshot");
      const late = yield* client.status(
        workspaceId,
        () =>
          second
            .status(
              workspaceId,
              () =>
                Effect.succeed({
                  workspaceId,
                  workspace: { ...checkpoint, state: "stopped" },
                  next: [],
                }),
              original.requestId,
            )
            .pipe(
              Effect.as({
                workspaceId,
                workspace: { ...checkpoint, state: "running" },
                pending: {
                  requestId: start.requestId,
                  method: "start",
                  delivery: "settled",
                  outcome: "success",
                },
                next: [],
              } as const),
            ),
        start.requestId,
      );
      expect(late.workspace).toMatchObject({ generation: 2, state: "stopped" });
      expect(late.pending).toMatchObject({ requestId: start.requestId, outcome: "success" });
      const [row] = yield* client.list;
      expect(row).toMatchObject({ generation: 2, state: "stopped", pendingRequests: [] });
    }),
  ),
);
