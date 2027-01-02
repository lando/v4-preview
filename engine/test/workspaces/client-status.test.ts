import { expect, test } from "bun:test";
import { annotateWorkspaceReceipt } from "@lando/sdk/command-result";
import { WorkspaceRequestError } from "@lando/sdk/errors";
import { Cause, Effect } from "effect";
import { create, lost, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test.each(["annotation", "typed receipt"] as const)(
  "an unfinished %s cannot authorize a removal verdict",
  (unfinished) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        const failed = yield* Effect.flip(
          client.mutate({ method: "stop", workspace: workspaceId }, (intent) => {
            const receipt = settled(intent);
            const checkpoint = { ...receipt, delivery: "unfinished" as const };
            const cause = Cause.fail(
              new WorkspaceRequestError({
                reason: "removed",
                message: "Removed.",
                remediation: "Inspect the workspace.",
                context: { receipt: unfinished === "typed receipt" ? checkpoint : receipt },
              }),
            );
            return Effect.failCause(
              annotateWorkspaceReceipt(cause, unfinished === "annotation" ? checkpoint : receipt),
            );
          }),
        );
        expect(failed).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
        expect(yield* client.list).toMatchObject([{ workspaceId, state: "running" }]);
      }),
    )(),
);

test(
  "late request-specific status cannot return an older workspace or offer a fenced resume",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const second = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const start = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
        Effect.succeed({ ...settled(intent, { state: "partial" }), delivery: "unfinished" }),
      );
      const { workspace } = start;
      if (!workspace) return yield* Effect.die("missing workspace snapshot");
      const pending = { requestId: start.requestId, method: "start", delivery: "unfinished" } as const;
      const late = yield* client.status(
        workspaceId,
        () =>
          second
            .mutate({ method: "stop", workspace: workspaceId }, succeed)
            .pipe(Effect.orDie, Effect.as({ workspaceId, workspace, pending, next: start.next })),
        start.requestId,
      );
      expect(late.workspace).toMatchObject({ generation: 3, state: "stopped" });
      expect(late.pending).toBeUndefined();
      expect(late.next).toEqual([]);
    }),
  ),
);

test.each(["unknown", "undelivered"] as const)(
  "a target reporting %s does not disprove a lost stop or hide the live workspace",
  (delivery) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        yield* Effect.flip(client.mutate({ method: "stop", workspace: workspaceId }, lost));
        const reopened = yield* open();
        const row = (yield* reopened.list)[0];
        if (!row) return yield* Effect.die("missing row");
        const { pendingRequests, ...info } = row;
        const [pending] = pendingRequests;
        if (!pending) return yield* Effect.die("missing stop");
        const headCommit = "b".repeat(40);
        const status = yield* reopened.status(workspaceId, () =>
          Effect.succeed({
            workspaceId,
            workspace: { ...info, headCommit, fresh: true },
            pending: { ...pending, delivery },
            next: [],
          }),
        );
        expect(status.pending).toEqual({ ...pending, delivery: "unknown" });
        expect(status.next).toMatchObject([
          { id: "apps:workspace:status", args: { workspace: workspaceId } },
          { id: "apps:workspace:stop", flags: { request: pending.requestId }, on: "client" },
        ]);
        expect(status.workspace).toMatchObject({ headCommit, fresh: true });
        expect(yield* reopened.list).toMatchObject([{ pendingRequests, headCommit, fresh: false }]);
      }),
    )(),
);

test.each(["unfinished", "stale"] as const)(
  "a late unknown status respects a concurrent %s verdict",
  (verdict) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const { workspaceId, workspace } = yield* client.mutate(create, succeed);
        yield* Effect.flip(client.mutate({ method: "stop", workspace: workspaceId }, lost));
        const pending = (yield* client.list)[0]?.pendingRequests[0];
        if (!pending || !workspace) return yield* Effect.die("missing stop");
        const other = yield* open();
        const progress =
          verdict === "stale"
            ? { ...pending, delivery: "settled" as const, outcome: "stale" }
            : { ...pending, delivery: "unfinished" as const };
        const concurrent = other.status(workspaceId, () =>
          Effect.succeed({ workspaceId, pending: progress, next: [] }),
        );
        const delayed = {
          workspaceId,
          workspace,
          pending: { ...pending, delivery: "unknown" },
          next: [],
        } as const;
        const late = yield* client.status(workspaceId, () => concurrent.pipe(Effect.as(delayed)));
        if (verdict === "stale") {
          expect(late.pending).toBeUndefined();
          expect(late.next).toEqual([]);
        } else {
          expect(late.pending).toEqual(progress);
          expect(late.next.at(-1)).toMatchObject({ flags: { request: pending.requestId } });
        }
        expect(late.workspace).toMatchObject({ workspaceId, fresh: true });
      }),
    )(),
);

test(
  "a settled create receipt with a supplied placeholder is a protocol error",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const failure = yield* Effect.flip(
        client.mutate(create, (intent) => Effect.succeed(settled(intent, { state: "pending" }))),
      );
      expect(failure).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
      const reopened = yield* open();
      const recorded = { state: "pending", pendingRequests: [{ method: "create" }] };
      expect(yield* reopened.list).toMatchObject([recorded]);
    }),
  ),
);

test.each(["receipt", "status"] as const)(
  "a settled create %s can omit its workspace until the next observation",
  (surface) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const identity = yield* Effect.gen(function* () {
          if (surface === "receipt")
            return yield* client.mutate(create, ({ workspaceId, requestId, method }) =>
              Effect.succeed({ workspaceId, requestId, method, delivery: "settled", next: [] }),
            );
          yield* Effect.flip(client.mutate(create, lost));
          const row = (yield* client.list)[0];
          const pending = row?.pendingRequests[0];
          if (!row || !pending) return yield* Effect.die("missing create request");
          const { workspaceId } = row;
          const answer = yield* client.status(
            workspaceId,
            () =>
              Effect.succeed({
                workspaceId,
                pending: { ...pending, delivery: "settled", outcome: "success" },
                next: [],
              }),
            pending.requestId,
          );
          expect(answer.workspace).toBeUndefined();
          return { workspaceId, requestId: pending.requestId };
        });
        if ("workspace" in identity) expect(identity.workspace).toBeUndefined();
        const { workspaceId, requestId } = identity;
        const reopened = yield* open();
        const row = (yield* reopened.list)[0];
        if (!row) return yield* Effect.die("missing settled create");
        expect(row).toMatchObject({ workspaceId, name: create.name, state: "pending" });
        const { pendingRequests, ...info } = row;
        expect(pendingRequests).toEqual([]);
        expect(row.generation).toBeUndefined();
        expect(yield* Effect.flip(reopened.mutate(create, unexpected))).toMatchObject({
          reason: "name-in-use",
        });
        const observed = yield* reopened.status(
          workspaceId,
          () =>
            Effect.succeed({
              workspaceId,
              workspace: { ...info, generation: 1, state: "running", fresh: true },
              pending: { requestId, method: "create", delivery: "settled", outcome: "success" },
              next: [],
            }),
          requestId,
        );
        expect(observed.pending).toMatchObject({ requestId, delivery: "settled", outcome: "success" });
        yield* reopened.status(
          workspaceId,
          () =>
            Effect.succeed({
              workspaceId,
              pending: { requestId, method: "create", delivery: "settled", outcome: "success" },
              next: [],
            }),
          requestId,
        );
        const saved = yield* open();
        expect(yield* saved.list).toMatchObject([{ workspaceId, generation: 1, state: "running" }]);
      }),
    )(),
);

test.each(["only a placeholder", "no outcome", "a foreign pending request"] as const)(
  "a settled create status with %s cannot clear the client's pending request",
  (fault) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        yield* Effect.flip(client.mutate(create, lost));
        const row = (yield* client.list)[0];
        if (!row) return yield* Effect.die("missing row");
        const { pendingRequests, ...info } = row;
        const [pending] = pendingRequests;
        if (!pending) return yield* Effect.die("missing create");
        const workspace = {
          ...info,
          state: "running" as const,
          generation: 1,
          ...(fault === "a foreign pending request" && { pending: { ...pending, requestId: "foreign" } }),
        };
        const failure = yield* Effect.flip(
          client.status(row.workspaceId, ({ workspaceId }) =>
            Effect.succeed({
              workspaceId,
              workspace: fault === "only a placeholder" ? info : workspace,
              pending: {
                ...pending,
                delivery: "settled" as const,
                ...(fault !== "no outcome" && { outcome: "success" }),
              },
              next: [],
            }),
          ),
        );
        expect(failure).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
        expect(yield* client.list).toEqual([row]);
      }),
    )(),
);
