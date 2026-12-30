import { expect, test } from "bun:test";
import { WorkspaceRequestError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { builder, create, lost, offline, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test.each(["foreign", "nonterminal", "bare"] as const)("status handles a %s removal reply", (kind) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const original = yield* client.mutate(create, succeed);
      const other = yield* client.mutate({ ...create, name: "other" }, succeed);
      const receipt =
        kind === "foreign"
          ? { ...other, method: "remove" as const }
          : { ...original, delivery: "unfinished" as const };

      const failure = yield* Effect.flip(
        client.status(create.name, () =>
          Effect.fail(
            new WorkspaceRequestError({
              reason: "removed",
              message: "removed",
              remediation: "use a new ID",
              ...(kind !== "bare" && { context: { receipt } }),
            }),
          ),
        ),
      );

      const reopened = yield* open();
      expect(failure).toMatchObject(
        kind === "bare"
          ? { _tag: "WorkspaceRequestError", reason: "removed" }
          : { _tag: "WorkspaceMachineError", reason: "protocol" },
      );
      expect(new Set((yield* reopened.list).map((row) => row.workspaceId))).toEqual(
        new Set(kind === "bare" ? [other.workspaceId] : [original.workspaceId, other.workspaceId]),
      );
    }),
  )(),
);

test(
  "simultaneous creates on different machines admit exactly one name",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const first = yield* open();
      const second = yield* open();
      yield* first.bind(builder);
      const results = yield* Effect.all(
        [
          Effect.result(first.mutate(create, succeed)),
          Effect.result(second.mutate({ ...create, machine: "builder" }, succeed)),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      expect(results.filter(Result.isFailure)).toMatchObject([
        { failure: { _tag: "WorkspaceRequestError", reason: "name-in-use" } },
      ]);
      expect(yield* first.list).toHaveLength(1);
    }),
  ),
);

test(
  "a failed original connection cannot release a name after another dispatch lost its reply",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const second = yield* open();
      yield* Effect.flip(
        client.mutate({ ...create, machine: "builder" }, ({ requestId }) =>
          Effect.gen(function* () {
            const retry = yield* Effect.result(second.mutate({ method: "create", requestId }, lost));
            expect(Result.isFailure(retry) && retry.failure).toMatchObject({ reason: "response-lost" });
            return yield* offline();
          }),
        ),
      );
      expect(yield* second.list).toMatchObject([{ name: create.name, state: "pending", machine: "builder" }]);
      expect(yield* Effect.flip(second.mutate(create, unexpected))).toMatchObject({ reason: "name-in-use" });
    }),
  ),
);

test(
  "status without target evidence keeps an unknown request; a later answer supplies the next fence",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* Effect.flip(client.mutate(create, lost));
      const row = (yield* client.list)[0];
      if (!row) return yield* Effect.die("missing row");
      const {
        pendingRequests: [pending],
        ...info
      } = row;
      if (!pending) return yield* Effect.die("missing request");
      const { requestId } = pending;
      const status = yield* client.status("spike", ({ workspaceId }) =>
        Effect.succeed({ workspaceId, next: [] }),
      );
      expect(status.pending).toEqual({ ...pending, delivery: "unknown" });
      expect(status.next).toMatchObject([
        { id: "apps:workspace:status", args: { workspace: row.workspaceId } },
        { id: "apps:workspace:create", flags: { request: requestId } },
      ]);
      expect((yield* client.list)[0]?.pendingRequests[0]?.requestId).toBe(requestId);
      const headCommit = "b".repeat(40);
      yield* client.status(row.workspaceId, (query) => {
        if (query.requestId !== requestId) return Effect.die("status omitted the unknown request");
        return Effect.succeed({
          workspaceId: query.workspaceId,
          pending: { method: "create" as const, requestId, delivery: "settled" as const, outcome: "success" },
          workspace: { ...info, state: "running" as const, generation: 4, headCommit, fresh: true },
          next: [],
        });
      });
      const reopened = yield* open();
      expect((yield* reopened.list)[0]?.pendingRequests).toEqual([]);
      expect((yield* reopened.lookup("spike")).info).toMatchObject({
        headCommit,
        generation: 4,
        fresh: false,
      });
      yield* reopened.mutate({ method: "stop", workspace: "spike" }, succeed);
      expect((yield* reopened.lookup("spike")).info.generation).toBe(5);
    }),
  ),
);

test(
  "late start after its retry and a newer stop does not overwrite the stop",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.mutate(create, succeed);
      const other = yield* open();
      yield* client.mutate({ method: "start", workspace: create.name }, (intent) =>
        Effect.gen(function* () {
          yield* other.mutate({ method: "start", requestId: intent.requestId }, succeed);
          yield* other.mutate({ method: "stop", workspace: create.name }, succeed);
          return settled(intent);
        }),
      );
      const rows = yield* client.list;
      expect(rows).toMatchObject([{ state: "stopped", generation: 3 }]);
      expect(rows[0]?.pendingRequests).toEqual([]);
    }),
  ),
);

test(
  "a late same-generation status cannot undo a fetch or change a frozen remove after the next fetch",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const { workspaceId } = yield* client.mutate({ ...create, machine: "builder" }, succeed);
      const snapshot = yield* client.lookup(workspaceId);
      const fetched = "c".repeat(40);
      yield* client.status(workspaceId, () =>
        client.recordFetch(snapshot, fetched).pipe(
          Effect.as({
            workspaceId,
            workspace: { ...snapshot.info, headCommit: create.commit, fresh: true },
            next: [],
          }),
        ),
      );
      const known = yield* client.lookup(workspaceId);
      expect(known).toMatchObject({ info: { headCommit: fetched }, lastFetchedCommit: fetched });
      expect(
        yield* Effect.flip(
          client.mutate({ method: "remove", workspace: workspaceId, includeIgnored: true }, unexpected),
        ),
      ).toMatchObject({ reason: "not-host" });
      yield* Effect.flip(
        client.mutate({ method: "remove", workspace: workspaceId, preservedCommit: fetched }, lost),
      );
      const pending = (yield* client.list)[0]?.pendingRequests[0];
      if (!pending) return yield* Effect.die("missing remove");
      yield* client.recordFetch(known, "d".repeat(40));
      yield* client.mutate({ method: "remove", requestId: pending.requestId }, (intent) =>
        intent.method === "remove" && intent.preservedCommit === fetched ? succeed(intent) : unexpected(),
      );
      expect(yield* client.list).toEqual([]);
    }),
  ),
);

test(
  "a removal learned from status wins over late and replayed creates after name reuse",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const second = yield* open();
      const original = yield* client.mutate(create, (intent) =>
        Effect.gen(function* () {
          yield* second.mutate({ method: "create", requestId: intent.requestId }, succeed);
          const remove = yield* Effect.result(
            second.mutate({ method: "remove", workspace: intent.workspaceId }, lost),
          );
          expect(Result.isFailure(remove) && remove.failure).toMatchObject({ reason: "response-lost" });
          yield* second.status(intent.workspaceId, ({ workspaceId, requestId }) =>
            requestId
              ? Effect.succeed({
                  workspaceId,
                  pending: {
                    requestId,
                    method: "remove" as const,
                    delivery: "settled" as const,
                    outcome: "removed",
                  },
                  next: [],
                })
              : unexpected(),
          );
          yield* second.mutate({ ...create, commit: "b".repeat(40) }, succeed);
          return settled(intent);
        }),
      );
      yield* client.mutate({ method: "create", requestId: original.requestId }, succeed);
      expect(yield* client.list).toMatchObject([{ name: create.name, commit: "b".repeat(40) }]);
      expect(yield* Effect.flip(client.lookup(original.workspaceId))).toMatchObject({ reason: "unknown" });
    }),
  ),
);

test(
  "a binding cannot redirect live records and explicit forgetting wins over an in-flight reply",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const replacement = { ...builder, userDataRootIdentity: "new-data" };
      const original = yield* client.mutate({ ...create, machine: "builder" }, (intent) =>
        Effect.gen(function* () {
          const bind = yield* Effect.result(client.bind(replacement));
          const unbind = yield* Effect.result(client.unbind(builder.alias));
          expect(Result.isFailure(bind) && bind.failure).toMatchObject({ reason: "in-use" });
          expect(Result.isFailure(unbind) && unbind.failure).toMatchObject({ reason: "in-use" });
          expect(yield* client.unbind(builder.alias, true)).toEqual([intent.workspaceId]);
          yield* client.bind(replacement);
          return settled(intent);
        }),
      );
      expect(yield* client.list).toEqual([]);
      expect(
        yield* Effect.flip(client.mutate({ method: "create", requestId: original.requestId }, unexpected)),
      ).toMatchObject({ reason: "unknown-request" });
    }),
  ),
);
