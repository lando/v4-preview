import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { WorkspaceMachineError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  ["denied", "revoked", undefined],
  ["protocol", undefined, "revoked"],
] as const)(
  "a machine refusal for %s replays but rejects a corrupted denial field",
  (reason, denial, corruptDenial) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let refuse = true;
          const h = yield* fixture({
            probeSource: () =>
              refuse
                ? Effect.fail(
                    new WorkspaceMachineError({
                      message: "Request refused.",
                      remediation: "Check the machine.",
                      reason,
                      ...(denial === undefined ? {} : { denial }),
                    }),
                  )
                : Effect.succeed({ objects: "present" }),
          });
          const intent = h.create("one");
          yield* Effect.flip(h.run(intent));
          refuse = false;
          const replay = yield* Effect.flip(h.run(intent));
          expect(replay).toMatchObject({
            _tag: "WorkspaceMachineError",
            reason,
            context: { receipt: { requestId: intent.requestId, delivery: "settled" } },
          });
          if (replay._tag !== "WorkspaceMachineError") return yield* replay;
          expect(replay.denial).toBe(denial);

          const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
          const state = yield* bucket.get;
          if (!state) throw new Error("Expected the persisted machine refusal.");
          const requests = state.requests.map((row) =>
            row.intent.requestId === intent.requestId &&
            row.result.state === "settled" &&
            row.result.verdict === "refused"
              ? {
                  ...row,
                  result: { ...row.result, failure: { ...row.result.failure, denial: corruptDenial } },
                }
              : row,
          );
          yield* Effect.promise(() =>
            writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...state, requests } })),
          );

          expect(yield* Effect.result(bucket.get)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "decode" },
          });
        }),
      ),
    ),
);

test.each([
  ["foreign workspace", { workspaceId: "other" }],
  ["foreign project", { project: "another-clone" }],
  ["foreign workspace machine", { machine: "another-machine" }],
  ["missing generation", { generation: undefined }],
  ["unfenced generation", { generation: 2 }],
] as const)("a historical create receipt with %s fails closed", (_, changes) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const intent = h.create("one");
        const { workspaceId, name, machine, scope } = intent;
        const created = yield* h.run(intent);
        yield* h.run({
          workspaceId,
          name,
          machine,
          scope,
          method: "stop",
          requestId: "stop-one",
          generation: 1,
        });
        expect(yield* h.run(intent)).toEqual(created);

        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const state = yield* bucket.get;
        if (!state) throw new Error("Expected the persisted workspace history.");
        const requests = state.requests.map((row) => {
          if (row.intent.requestId !== intent.requestId || row.result.state !== "settled") return row;
          const { receipt } = row.result;
          return {
            ...row,
            result: {
              ...row.result,
              receipt: { ...receipt, workspace: { ...receipt.workspace, ...changes } },
            },
          };
        });
        yield* Effect.promise(() =>
          writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...state, requests } })),
        );

        expect(yield* Effect.result(h.run(intent))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "decode" },
        });
      }),
    ),
  ),
);

test.each(["active", "tombstoned"] as const)("a %s workspace with a generation gap fails closed", (history) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const create = h.create("one");
        const { workspaceId, name, machine, scope } = create;
        const base = { workspaceId, name, machine, scope };
        const stop = { ...base, method: "stop", requestId: "stop-one", generation: 1 } as const;
        const last = {
          ...base,
          method: history === "active" ? "start" : "remove",
          requestId: "last-one",
          generation: 2,
        } as const;
        yield* h.run(create);
        yield* h.run(stop);
        const finished = yield* h.run(last);
        expect(yield* h.run(last)).toEqual(finished);

        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const state = yield* bucket.get;
        if (!state) throw new Error("Expected the persisted workspace history.");
        const requests = state.requests.filter(({ intent }) => intent.requestId !== stop.requestId);
        yield* Effect.promise(() =>
          writeFile(bucket.path, JSON.stringify({ version: 1, data: { ...state, requests } })),
        );

        expect(yield* Effect.result(h.run(last))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "decode" },
        });
      }),
    ),
  ),
);
