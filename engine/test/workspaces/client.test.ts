import { expect, test } from "bun:test";
import { WorkspaceAdmissionError, WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { builder, create, lost, offline, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test(
  "a cancelled dispatch reserves its name across machines before send without holding the ledger lock",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const sent = yield* Deferred.make<WorkspaceIntent>();
      const fiber = yield* Effect.forkChild(
        client.mutate({ ...create, machine: "builder" }, (intent) =>
          Deferred.succeed(sent, intent).pipe(Effect.andThen(Effect.never)),
        ),
      );
      const { requestId, workspaceId } = yield* Deferred.await(sent).pipe(Effect.timeout("2 seconds"));
      const other = yield* open("alias");
      expect(yield* Effect.flip(other.mutate(create, unexpected))).toMatchObject({ reason: "name-in-use" });
      yield* Fiber.interrupt(fiber);
      expect(yield* other.list).toMatchObject([
        {
          name: "spike",
          machine: "builder",
          state: "pending",
          pendingRequests: [{ requestId, method: "create" }],
        },
      ]);
      yield* other.mutate({ method: "create", requestId }, succeed);
      expect((yield* client.lookup(workspaceId)).info.state).toBe("running");
    }),
  ),
);

test(
  "a lost answer retries exactly the original commit, offer, resources and scope across restart",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const input = { ...create, machine: "builder", agent: "coder", memoryBytes: 1073741824, ttlMs: 900000 };
      const failure = yield* Effect.flip(client.mutate(input, lost));
      if (failure._tag !== "WorkspaceUncertainError" || !failure.context) return yield* Effect.die(failure);
      const { requestId, workspaceId } = failure.context.receipt;
      expect(failure.context.receipt).toMatchObject({
        delivery: "unknown",
        machine: { alias: "builder" },
        next: [
          { kind: "inspect", args: { workspace: workspaceId } },
          { kind: "resume", flags: { request: requestId } },
        ],
      });
      const reopened = yield* open();
      yield* reopened.bind({ ...builder, offer: { label: "shop", generation: "offer_2" } });
      const retry = { method: "create", requestId } as const;
      for (const changed of [
        { commit: "b".repeat(40) },
        { machine: "local" },
        { cpus: 2 },
        { noTransfer: true },
      ]) {
        expect(yield* Effect.flip(reopened.mutate({ ...retry, ...changed }, unexpected))).toMatchObject({
          reason: "intent-changed",
        });
      }
      yield* reopened.mutate(retry, (intent, binding) =>
        binding?.offer.generation === builder.offer.generation ? succeed(intent) : unexpected(),
      );
      const record = yield* reopened.lookup(workspaceId);
      expect(record.scope.offer).toEqual(builder.offer);
      expect(record.info).toMatchObject({ commit: create.commit, generation: 1, fresh: false });
      const replay = yield* reopened.mutate(retry, (intent) => {
        expect(intent).toEqual({
          ...input,
          requestId,
          workspaceId,
          generation: 0,
          scope: record.scope,
          machine: { alias: "builder", installationId: builder.installationId },
        });
        return succeed(intent);
      });
      expect(replay.requestId).toBe(requestId);
    }),
  ),
);

test(
  "each canonical clone has private requests, aliases and workspace names but shares installation identity",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const first = yield* open();
      yield* first.bind(builder);
      const remote = yield* first.mutate({ ...create, machine: "builder" }, succeed);
      const second = yield* open("second");
      expect(yield* second.bindings).toEqual([]);
      expect(yield* Effect.flip(second.lookup(remote.workspaceId))).toMatchObject({ reason: "unknown" });
      expect(
        yield* Effect.flip(second.mutate({ method: "create", requestId: remote.requestId }, unexpected)),
      ).toMatchObject({ reason: "unknown-request" });
      const local = yield* second.mutate(create, succeed);
      const a = (yield* first.lookup("spike")).scope;
      const b = (yield* second.lookup(local.workspaceId)).scope;
      expect(a.installationId).toBe(b.installationId);
      expect(a.projectId).not.toBe(b.projectId);
      expect(yield* Effect.flip(first.mutate(create, unexpected))).toMatchObject({ reason: "name-in-use" });
    }),
  ),
);

test(
  "only proven non-delivery or a settled create refusal releases an unobserved name",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const failure = yield* Effect.flip(client.mutate({ ...create, machine: "builder" }, offline));
      expect(failure).toMatchObject({
        reason: "unreachable",
        context: { receipt: { delivery: "undelivered" } },
      });
      expect(yield* client.list).toEqual([]);
      const refusal = yield* Effect.flip(
        client.mutate(create, ({ requestId, workspaceId, method }) =>
          Effect.fail(
            new WorkspaceAdmissionError({
              reason: "over-budget",
              message: "capacity",
              remediation: "wait",
              context: { receipt: { requestId, workspaceId, method, delivery: "settled", next: [] } },
            }),
          ),
        ),
      );
      expect(refusal).toMatchObject({ reason: "over-budget", context: { receipt: { delivery: "settled" } } });
      yield* client.mutate(create, succeed);
      expect(yield* client.list).toMatchObject([{ state: "running" }]);
    }),
  ),
);

test(
  "a checkpoint stays pending through a failed reconnect and learns a stopped terminal failure",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const failure = yield* Effect.flip(
        client.mutate(create, (intent) =>
          Effect.fail(
            new WorkspaceNotStartedError({
              reason: "start-failed",
              message: "partial",
              remediation: "retry",
              context: {
                receipt: {
                  ...settled(intent, { state: "partial" }),
                  delivery: "unfinished",
                  completed: ["checkout"],
                },
              },
            }),
          ),
        ),
      );
      expect(failure).toMatchObject({
        context: { receipt: { delivery: "unfinished", completed: ["checkout"] } },
      });
      const row = (yield* client.list)[0];
      const pending = row?.pendingRequests[0];
      if (!row || !pending) return yield* Effect.die("missing checkpoint");
      expect(row.state).toBe("partial");
      const retry = { method: "create", requestId: pending.requestId } as const;
      expect(yield* Effect.flip(client.mutate(retry, offline))).toMatchObject({
        context: { receipt: { delivery: "unfinished" } },
      });
      yield* Effect.flip(
        client.mutate(retry, (intent) =>
          Effect.fail(
            new WorkspaceNotStartedError({
              reason: "approval-required",
              message: "approval",
              remediation: "approve",
              context: { receipt: settled(intent, { state: "stopped" }) },
            }),
          ),
        ),
      );
      const rows = yield* client.list;
      expect(rows).toMatchObject([{ state: "stopped" }]);
      expect(rows[0]?.pendingRequests).toEqual([]);
      expect(yield* Effect.flip(client.mutate(create, unexpected))).toMatchObject({ reason: "name-in-use" });
    }),
  ),
);
