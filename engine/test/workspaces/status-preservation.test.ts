import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { workspaceClient } from "@lando/engine/workspaces/client";
import type { WorkspaceIntent } from "@lando/engine/workspaces/intent";
import { WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { create } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test("fresh status after a dirty removal refusal records HEAD and blocks stale preservation before dispatch", () =>
  Effect.gen(function* () {
    let currentHead: string = create.commit;
    const h = yield* fixture({
      head: () => Effect.sync(() => currentHead),
      guards: () =>
        Effect.fail(
          new WorkspaceRemoveRefusedError({
            reason: "dirty",
            message: "The checkout has changes.",
            remediation: "Preserve the changes.",
          }),
        ),
    });
    yield* Effect.promise(() => mkdir(h.repository.root));
    const open = workspaceClient(h.repository.root).pipe(Effect.provide(h.storeContext));
    const client = yield* open;
    const dispatch = (intent: WorkspaceIntent) => h.run(intent);
    const { workspaceId } = yield* client.mutate(create, dispatch);
    yield* client.mutate({ method: "stop", workspace: workspaceId }, dispatch);
    yield* client.recordFetch(yield* client.lookup(workspaceId), create.commit);

    const remove = { method: "remove", workspace: workspaceId } as const;
    const refusal = yield* Effect.flip(client.mutate(remove, dispatch));
    expect(refusal).toMatchObject({
      _tag: "WorkspaceRemoveRefusedError",
      reason: "dirty",
      context: { receipt: { delivery: "settled", workspace: { state: "stopped" } } },
    });

    const headCommit = "b".repeat(40);
    currentHead = headCommit;
    const status = yield* client.status(workspaceId, (query) =>
      h.target.status({ ...query, origin: h.origin }),
    );
    const reopened = yield* open;
    const recorded = yield* reopened.lookup(workspaceId);
    let dispatches = 0;
    const retry = yield* Effect.result(
      reopened.mutate({ ...remove, preservedCommit: create.commit }, (intent) => {
        dispatches++;
        return h.run(intent);
      }),
    );

    expect({ status, recorded: recorded.info.headCommit, retry, dispatches }).toMatchObject({
      status: { workspace: { state: "stopped", fresh: true, headCommit } },
      recorded: headCommit,
      retry: { _tag: "Failure", failure: { _tag: "WorkspaceRemoveRefusedError", reason: "changed" } },
      dispatches: 0,
    });
  }).pipe(Effect.scoped, Effect.runPromise));
