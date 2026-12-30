import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { workspaceClient } from "@lando/engine/workspaces/client";
import { WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { create, lost } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test("a lost stale refusal does not hide an older resumable removal on reopen", () =>
  Effect.gen(function* () {
    let destroys = 0;
    let interruptPrune = true;
    const host = yield* fixture({
      before: ({ entry }) =>
        interruptPrune && entry.step === "prune"
          ? Effect.fail(
              new WorkspaceRemoveRefusedError({
                reason: "changed",
                message: "The checkout changed after destroy.",
                remediation: "Check status.",
              }),
            )
          : Effect.void,
      after: ({ entry }) =>
        Effect.sync(() => {
          if (entry.step === "destroy") destroys += 1;
        }),
    });
    yield* Effect.promise(() => mkdir(host.repository.root));
    const open = workspaceClient(host.repository.root).pipe(Effect.provide(host.storeContext));
    const client = yield* open;
    const { workspaceId } = yield* client.mutate(create, (intent) => host.run(intent));
    const workspace = workspaceId;
    yield* client.mutate({ method: "stop", workspace }, (intent) => host.run(intent));
    const removal = yield* Effect.flip(
      client.mutate({ method: "remove", workspace }, (intent) =>
        host.run(intent).pipe(
          Effect.catchTag("WorkspaceRemoveRefusedError", (error) => {
            expect(error).toMatchObject({
              reason: "changed",
              context: { receipt: { delivery: "unfinished", completed: ["destroy"] } },
            });
            return lost();
          }),
        ),
      ),
    );
    const stop = yield* Effect.flip(
      client.mutate({ method: "stop", workspace }, (intent) =>
        host.run(intent).pipe(
          Effect.catchTag("WorkspaceRequestError", (error) => {
            expect(error).toMatchObject({ reason: "stale" });
            return lost();
          }),
        ),
      ),
    );
    if (removal._tag !== "WorkspaceUncertainError" || !removal.context) return yield* removal;
    if (stop._tag !== "WorkspaceUncertainError" || !stop.context) return yield* stop;
    expect(removal.reason).toBe("response-lost");
    expect(stop.reason).toBe("response-lost");

    const reopened = yield* open;
    const rows = yield* reopened.list;
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.workspaceId).toBe(workspaceId);
    expect(row?.pendingRequests).toEqual([
      { method: "remove", requestId: removal.context.receipt.requestId },
      { method: "stop", requestId: stop.context.receipt.requestId },
    ]);
    expect(row).not.toHaveProperty("pending");
    const [checkpoint, refused] = row?.pendingRequests ?? [];
    if (!checkpoint || !refused || checkpoint.method !== "remove") {
      return yield* Effect.die(new Error("Expected the removal checkpoint and the lost refusal."));
    }

    const status = (requestId: string) =>
      reopened.status(workspace, (query) => host.target.status({ ...query, origin: host.origin }), requestId);
    expect(yield* status(refused.requestId)).toMatchObject({
      pending: { ...refused, delivery: "settled", outcome: "stale" },
      next: [],
    });
    expect((yield* reopened.list)[0]?.pendingRequests).toEqual([checkpoint]);
    const recovery = yield* status(checkpoint.requestId);
    expect(recovery).toMatchObject({
      pending: { ...checkpoint, delivery: "unfinished", completed: ["destroy"] },
    });
    expect(recovery.next.map(({ kind }) => kind)).toEqual(["inspect", "resume"]);

    interruptPrune = false;
    const resume = { method: checkpoint.method, requestId: checkpoint.requestId };
    expect(yield* reopened.mutate(resume, (intent) => host.run(intent))).toMatchObject({
      ...checkpoint,
      workspaceId,
      delivery: "settled",
    });
    expect(destroys).toBe(1);
    expect(yield* reopened.list).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));
