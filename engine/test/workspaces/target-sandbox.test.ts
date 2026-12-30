import { expect, test } from "bun:test";
import { Effect } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test("validates sandbox names before dispatch and replays the selected service from the target ledger", () =>
  Effect.gen(function* () {
    const sandbox = "_worker";
    const resolved: string[] = [];
    const h = yield* fixture({
      resolveAgent: (_, name) =>
        Effect.sync(() => {
          resolved.push(name);
        }),
    });

    for (const agent of ["bad..key", "../worker"]) {
      const error = yield* Effect.flip(h.run({ ...h.create("invalid"), agent }));
      expect(error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
    }
    expect(resolved).toEqual([]);

    const intent = { ...h.create("one"), agent: sandbox };
    const result = yield* Effect.exit(h.run(intent));
    expect(resolved).toEqual([sandbox]);
    const receipt = yield* result;
    expect(receipt.workspace).toMatchObject({ sandbox, state: "running" });

    const reopened = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
    const status = yield* reopened.status({
      origin: h.origin,
      scope: h.scope,
      workspaceId: intent.workspaceId,
    });
    expect(status.workspace?.sandbox).toBe(sandbox);
    const replay = yield* reopened.mutate({ origin: h.origin, intent, digest: intentDigest(intent) });
    expect(replay).toEqual(receipt);
  }).pipe(Effect.scoped, Effect.runPromise));
