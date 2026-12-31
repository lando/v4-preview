import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { workspaceClient } from "@lando/engine/workspaces/client";
import type { WorkspaceIntent } from "@lando/engine/workspaces/intent";
import { WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { create, lost, onDisk, settled } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { method: "create", generation: 1, intermediate: "creating", terminal: "running", statusFirst: true },
  { method: "start", generation: 3, intermediate: "starting", terminal: "running", statusFirst: true },
  { method: "stop", generation: 2, intermediate: "stopping", terminal: "stopped", statusFirst: true },
  { method: "stop", generation: 2, intermediate: "stopping", terminal: "stopped", statusFirst: false },
] as const)(
  "$method keeps the settled state with overlapping status (status wins race: $statusFirst)",
  ({ method, generation, intermediate, terminal, statusFirst }) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const { target, run, storeContext, repository, origin } = yield* fixture({
        before: ({ workspace, entry }) =>
          workspace.generation === generation && entry.step === (method === "stop" ? "stop" : "activate")
            ? Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
      });
      yield* Effect.promise(() => mkdir(repository.root));
      const open = workspaceClient(repository.root).pipe(Effect.provide(storeContext));
      const client = yield* open;
      const observer = yield* open;
      const dispatch = (intent: WorkspaceIntent) => run(intent, origin);
      if (method !== "create") {
        yield* client.mutate(create, dispatch);
        if (method === "start") yield* client.mutate({ method: "stop", workspace: create.name }, dispatch);
      }
      const input = {
        create,
        start: { method: "start", workspace: create.name },
        stop: { method: "stop", workspace: create.name },
      } as const;
      const receiptHead = "d".repeat(40);
      const operation = yield* Effect.forkScoped(
        client.mutate(input[method], (intent) =>
          dispatch(intent).pipe(
            Effect.map((receipt) =>
              receipt.workspace
                ? { ...receipt, workspace: { ...receipt.workspace, headCommit: receiptHead } }
                : receipt,
            ),
          ),
        ),
      );
      yield* Deferred.await(paused).pipe(Effect.timeout("2 seconds"));
      const settle = Deferred.succeed(resume, undefined).pipe(Effect.andThen(Fiber.join(operation)));
      const status = yield* observer.status(create.name, (query) =>
        Effect.gen(function* () {
          const snapshot = yield* target.status({ ...query, origin });
          expect(snapshot.workspace).toMatchObject({ generation, state: intermediate });
          expect(snapshot.pending).toMatchObject({ method, delivery: "unfinished" });
          if (!statusFirst) yield* Effect.orDie(settle);
          return snapshot;
        }),
      );
      const fetched = "b".repeat(40);
      if (statusFirst) {
        const [row] = yield* observer.list;
        expect(row).toMatchObject({ generation, state: intermediate, pendingRequests: [{ method }] });
        yield* observer.recordFetch(yield* observer.lookup(create.name), fetched);
        expect(yield* settle).toMatchObject({
          delivery: "settled",
          workspace: { generation, state: terminal },
        });
      } else {
        expect(status.workspace).toMatchObject({ generation, state: terminal, headCommit: receiptHead });
        expect(status.pending).toBeUndefined();
      }
      const [row] = yield* client.list;
      expect(row).toMatchObject({
        generation,
        state: terminal,
        headCommit: statusFirst ? fetched : receiptHead,
      });
      expect(row?.pendingRequests).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("failed start replaces the in-flight state seen by status for an earlier settled request", () =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const failure = new WorkspaceNotStartedError({
      reason: "approval-required",
      message: "Workspace approval was not available.",
      remediation: "Review the approval on the hosting installation.",
    });
    const { target, run, storeContext, repository, origin } = yield* fixture({
      before: ({ workspace, entry }) =>
        workspace.generation === 3 && entry.step === "activate"
          ? Deferred.succeed(paused, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(Effect.fail(failure)),
            )
          : Effect.void,
    });
    yield* Effect.promise(() => mkdir(repository.root));
    const open = workspaceClient(repository.root).pipe(Effect.provide(storeContext));
    const client = yield* open;
    const observer = yield* open;
    const dispatch = (intent: WorkspaceIntent) => run(intent, origin);
    yield* client.mutate(create, dispatch);
    const stop = yield* client.mutate({ method: "stop", workspace: create.name }, dispatch);
    const start = yield* Effect.forkScoped(
      Effect.flip(client.mutate({ method: "start", workspace: create.name }, dispatch)),
    );
    yield* Deferred.await(paused).pipe(Effect.timeout("2 seconds"));
    const status = yield* observer.status(
      create.name,
      (query) => target.status({ ...query, origin }),
      stop.requestId,
    );
    expect(status.pending).toMatchObject({ requestId: stop.requestId, delivery: "settled" });
    expect((yield* observer.list)[0]).toMatchObject({ generation: 3, state: "starting" });

    yield* Deferred.succeed(resume, undefined);
    expect(yield* Fiber.join(start)).toMatchObject({
      reason: "approval-required",
      context: { receipt: { delivery: "settled", workspace: { generation: 3, state: "stopped" } } },
    });
    const [row] = yield* observer.list;
    expect(row).toMatchObject({ generation: 3, state: "stopped" });
    expect(row?.pendingRequests).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["carried forward", "read again", "fetched again"] as const)(
  "settled status resolves HEAD when the old commit was %s during the request",
  (source) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const observer = yield* open();
        const oldHead = "b".repeat(40);
        const terminalHead = "c".repeat(40);
        const { workspaceId, workspace } = yield* client.mutate(create, (intent) =>
          Effect.succeed(settled(intent, { headCommit: oldHead })),
        );
        if (!workspace) return yield* Effect.die("missing created workspace");
        const { headCommit: _oldHead, ...identity } = workspace;
        yield* Effect.flip(client.mutate({ method: "stop", workspace: workspaceId }, lost));
        const marker = (yield* client.list)[0]?.pendingRequests[0];
        if (!marker) return yield* Effect.die("missing stop request");
        const generation = 2;
        const terminal = {
          workspaceId,
          workspace: { ...identity, state: "stopped", generation, headCommit: terminalHead },
          pending: { ...marker, delivery: "settled", outcome: "success" },
          next: [],
        } as const;

        const status = yield* client.status(workspaceId, () =>
          Effect.gen(function* () {
            yield* observer.status(workspaceId, () =>
              Effect.succeed({
                workspaceId,
                workspace: {
                  ...identity,
                  state: "stopping",
                  generation,
                  ...(source === "read again" && { headCommit: oldHead }),
                },
                pending: { ...marker, delivery: "unfinished" },
                next: [],
              }),
            );
            if (source === "fetched again") {
              yield* observer.recordFetch(yield* observer.lookup(workspaceId), oldHead);
            }
            expect((yield* observer.list)[0]).toMatchObject({ state: "stopping", headCommit: oldHead });
            return terminal;
          }),
        );

        const headCommit = source === "carried forward" ? terminalHead : oldHead;
        expect(status.workspace).toMatchObject({ generation, state: "stopped", headCommit });
        expect((yield* observer.list)[0]).toMatchObject({ generation, state: "stopped", headCommit });
      }),
    )(),
);
