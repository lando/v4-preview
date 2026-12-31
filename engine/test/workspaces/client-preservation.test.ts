import { expect, test } from "bun:test";
import { Effect } from "effect";
import { builder, create, lost, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test(
  "a stale preservation check reserves no removal; status and fetch allow a new frozen request",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const original = yield* client.mutate({ ...create, machine: builder.alias }, (intent) =>
        Effect.succeed(settled(intent, { state: "stopped", headCommit: create.commit })),
      );
      const { workspaceId } = original;
      const before = yield* client.lookup(workspaceId);
      const headCommit = "b".repeat(40);
      const observed = { ...before.info, headCommit, fresh: true };
      const other = yield* open();
      yield* other.status(workspaceId, () => Effect.succeed({ workspaceId, workspace: observed, next: [] }));
      // A fetch that started before the newer observation still preserved the old commit.
      yield* client.recordFetch(before, create.commit);

      const remove = { method: "remove", workspace: workspaceId } as const;
      const refusal = yield* Effect.flip(
        client.mutate({ ...remove, preservedCommit: create.commit }, unexpected),
      );
      expect(refusal).toMatchObject({ _tag: "WorkspaceRemoveRefusedError", reason: "changed" });
      expect(refusal).not.toHaveProperty("context");
      yield* client.status(workspaceId, (query) => {
        expect(query).toMatchObject({ workspaceId });
        expect(query.requestId).toBeUndefined();
        return Effect.succeed({ workspaceId, workspace: observed, next: [] });
      });
      yield* client.recordFetch(yield* client.lookup(workspaceId), headCommit);

      const disconnected = yield* Effect.flip(
        client.mutate({ ...remove, preservedCommit: headCommit }, (intent, _binding, metadata) => {
          expect(metadata).toEqual({ resume: false });
          expect(intent).toMatchObject({ workspaceId, preservedCommit: headCommit });
          return lost();
        }),
      );
      if (disconnected._tag !== "WorkspaceUncertainError" || !disconnected.context)
        return yield* Effect.die(disconnected);
      const { requestId } = disconnected.context.receipt;
      expect(requestId).not.toBe(original.requestId);
      const retry = { method: "remove", requestId } as const;
      expect(
        yield* Effect.flip(client.mutate({ ...retry, preservedCommit: create.commit }, unexpected)),
      ).toMatchObject({ _tag: "WorkspaceRequestError", reason: "intent-changed" });
      const receipt = yield* client.mutate(retry, (intent, _binding, metadata) => {
        expect(metadata).toEqual({ resume: true });
        expect(intent).toMatchObject({ workspaceId, requestId, preservedCommit: headCommit });
        return succeed(intent);
      });
      expect(receipt.requestId).toBe(requestId);
      expect(yield* client.list).toEqual([]);
    }),
  ),
);
