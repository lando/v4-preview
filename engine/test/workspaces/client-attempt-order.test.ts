import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { Effect } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { create, lost, offline, onDisk, settled, succeed } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test(
  "a lost retry reservation does not hide an equal-generation partial status with fresh HEAD",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const other = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const start = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
        Effect.succeed({ ...settled(intent, { state: "starting" }), delivery: "unfinished" }),
      );
      const { workspace, requestId, method } = start;
      if (!workspace) return yield* Effect.die("missing starting snapshot");
      const headCommit = "b".repeat(40);
      const status = yield* client.status(workspaceId, () =>
        Effect.flip(other.mutate({ method: "start", requestId }, lost)).pipe(
          Effect.orDie,
          Effect.as({
            workspaceId,
            workspace: { ...workspace, state: "partial" as const, headCommit },
            pending: { requestId, method, delivery: "unfinished" as const },
            next: [],
          }),
        ),
      );
      expect(status.workspace).toMatchObject({ state: "partial", headCommit });
      expect((yield* other.lookup(workspaceId)).info).toMatchObject({ state: "partial", headCommit });
    }),
  ),
);

test.each([
  ["first resume", 0, false, "partial"],
  ["repeated resume", 1, false, "partial"],
  ["overlapping repeated resume", 1, true, "starting"],
] as const)(
  "a late partial after %s respects the dispatch that observed in-flight work",
  (_label, missed, overlap, state) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        yield* Effect.flip(client.mutate({ method: "start", workspace: workspaceId }, lost));
        const pending = (yield* client.list)[0]?.pendingRequests[0];
        if (!pending) return yield* Effect.die("missing start request");
        const retry = { method: "start", requestId: pending.requestId } as const;
        if (missed) yield* Effect.flip(client.mutate(retry, lost));
        const reopened = yield* open();
        const other = yield* open();

        const checkpoint = yield* reopened.mutate(retry, (intent) =>
          Effect.gen(function* () {
            if (overlap) yield* Effect.flip(other.mutate(retry, lost)).pipe(Effect.orDie);
            yield* other.status(workspaceId, () => {
              const live = settled(intent, { state: "starting" });
              return Effect.succeed({
                workspaceId,
                ...(live.workspace && { workspace: live.workspace }),
                pending: { ...pending, delivery: "unfinished" },
                next: [],
              });
            });
            return { ...settled(intent, { state: "partial" }), delivery: "unfinished" };
          }),
        );
        expect(checkpoint.delivery).toBe("unfinished");
        expect(yield* other.list).toMatchObject([{ workspaceId, state, pendingRequests: [pending] }]);
      }),
    )(),
);

test.each([false, true])(
  "a fresh removal refusal refreshes a stopped snapshot at the same generation (overlapping offline retry: %s)",
  (overlap) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* fixture();
          yield* Effect.promise(() => mkdir(peer.repository.root));
          const open = workspaceClient(peer.repository.root).pipe(Effect.provide(peer.storeContext));
          const client = yield* open;
          const run = (intent: WorkspaceIntent) => peer.run(intent);
          const { workspaceId } = yield* client.mutate(create, run);
          yield* client.mutate({ method: "stop", workspace: workspaceId }, run);
          peer.running.add(workspaceId);
          const failed = yield* Effect.flip(
            client.mutate({ method: "remove", workspace: workspaceId }, (intent) =>
              Effect.gen(function* () {
                if (overlap) {
                  const other = yield* open.pipe(Effect.orDie);
                  const failure = yield* Effect.flip(
                    other.mutate({ method: "remove", requestId: intent.requestId }, offline),
                  ).pipe(Effect.orDie);
                  expect(failure).toMatchObject({ reason: "unreachable" });
                }
                return yield* run(intent);
              }),
            ),
          );
          expect(failed).toMatchObject({ reason: "not-stopped" });
          const reopened = yield* open;
          expect((yield* reopened.lookup(workspaceId)).info).toMatchObject({
            state: "running",
            generation: 2,
          });
        }),
      ),
    ),
);

test("a replayed terminal stop settles without reverting a newer stable observation at the same generation", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* fixture();
        yield* Effect.promise(() => mkdir(peer.repository.root));
        const open = workspaceClient(peer.repository.root).pipe(Effect.provide(peer.storeContext));
        const client = yield* open;
        const run = (intent: WorkspaceIntent) => peer.run(intent);
        const { workspaceId, requestId } = yield* client.mutate(create, run);
        yield* Effect.flip(
          client.mutate({ method: "stop", workspace: workspaceId }, (intent) =>
            run(intent).pipe(Effect.andThen(lost())),
          ),
        );
        const pending = (yield* client.list)[0]?.pendingRequests[0];
        if (!pending) return yield* Effect.die("missing stop request");
        peer.running.add(workspaceId);
        yield* client.mutate({ ...create, name: "sibling" }, run);
        const read = (query: Omit<Parameters<typeof peer.target.status>[0], "origin">) =>
          peer.target.status({ ...query, origin: peer.origin });
        const observed = yield* client.status(workspaceId, read, requestId);
        expect(observed.workspace).toMatchObject({ state: "running", generation: 2, claim: {} });
        const reopened = yield* open;
        const replayed = yield* reopened.mutate({ method: "stop", requestId: pending.requestId }, run);
        expect(replayed).toMatchObject({
          delivery: "settled",
          workspace: { state: "stopped", generation: 2 },
        });
        const saved = yield* open;
        const [row] = (yield* saved.list).filter((item) => item.workspaceId === workspaceId);
        expect(row).toMatchObject({ state: "running", generation: 2, claim: {} });
        expect(row?.pendingRequests).toEqual([]);
      }),
    ),
  ));
