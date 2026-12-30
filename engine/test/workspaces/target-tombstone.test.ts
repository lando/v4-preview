import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect, Schema, type Scope } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { TargetRequest } from "../../src/workspaces/target-request-schema.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const corrupt = (path: string, data: unknown) =>
  Effect.promise(() => writeFile(path, JSON.stringify({ version: 1, data })));
const decodeFailure = { _tag: "Failure", failure: { _tag: "StateStoreError", reason: "decode" } };
const stopAndRemoveIntents = (create: ReturnType<Effect.Success<ReturnType<typeof fixture>>["create"]>) => {
  const { workspaceId, name, machine, scope } = create;
  const base = { workspaceId, name, machine, scope };
  return {
    stop: { ...base, method: "stop", generation: 1, requestId: "stop-one" },
    remove: { ...base, method: "remove", generation: 2, requestId: "remove-one" },
  } as const;
};

test("losing a stored dirty refusal cannot replay a successful remove while the checkout still exists", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        guards: () =>
          Effect.fail(
            new WorkspaceRemoveRefusedError({
              reason: "dirty",
              message: "The checkout is dirty.",
              remediation: "Save your work.",
            }),
          ),
      });
      const create = h.create("one");
      const { stop, remove } = stopAndRemoveIntents(create);
      yield* h.run(create);
      yield* h.run(stop);
      const refusal = yield* Effect.result(h.run(remove));
      expect(refusal).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkspaceRemoveRefusedError", reason: "dirty" },
      });
      expect(yield* Effect.result(h.run(remove))).toEqual(refusal);
      const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
      const state = yield* bucket.get;
      if (!state) throw new Error("Expected a persisted remove refusal.");
      yield* corrupt(bucket.path, {
        ...state,
        requests: state.requests.map((row) =>
          row.intent.requestId === remove.requestId && row.result.state === "settled"
            ? { ...row, result: { ...row.result, failure: undefined } }
            : row,
        ),
      });

      const replay = yield* Effect.result(h.run(remove));
      expect([...h.worktrees]).toEqual(["one"]);
      expect([...h.deleted]).toEqual([]);
      expect(replay).toMatchObject(decodeFailure);
    }),
  ));

test.each([
  "missing tombstone",
  "missing completion",
  "completion is a failure",
  "completion is a stop",
  "completion skipped staging cleanup",
  "wrong request scope",
  "wrong workspace scope",
  "wrong workspace ID",
  "duplicate success in a second scope",
] as const)("the ledger rejects %s for a host-native retirement of a remote workspace", (variant) =>
  check(
    Effect.gen(function* () {
      let dirty = true;
      const h = yield* fixture({
        guards: () =>
          dirty
            ? Effect.fail(
                new WorkspaceRemoveRefusedError({
                  reason: "dirty",
                  message: "The checkout is dirty.",
                  remediation: "Save your work.",
                }),
              )
            : Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) }),
      });
      const offer = { label: "builder", generation: "first" };
      yield* h.target.publishOffer({
        ...offer,
        repository: h.repository,
        maxWorkspaces: 1,
        maxTransferBytes: 1024,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const owner = { installationId: "remote", projectId: h.scope.projectId, offer };
      const remote = { origin: "ssh", installationId: owner.installationId } as const;
      const create = { ...h.create("one"), scope: owner };
      const { stop, remove: remoteRemove } = stopAndRemoveIntents(create);
      const remove = { ...remoteRemove, scope: h.scope };
      yield* h.run(create, remote);
      yield* h.run(stop, remote);
      expect(yield* Effect.result(h.run(remoteRemove, remote))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "dirty" },
      });
      dirty = false;
      yield* h.target.revokeOffer(offer.label);
      const finished = yield* h.run(remove);
      expect(yield* h.run(remove)).toEqual(finished);
      expect(yield* Effect.result(h.run(create, remote))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "removed" },
      });

      const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
      const state = yield* bucket.get;
      const tombstone = state?.tombstones[0];
      const row = state?.requests.find(
        ({ intent }) =>
          intent.requestId === remove.requestId && intent.scope.installationId === h.scope.installationId,
      );
      if (!state || !tombstone || row?.result.state !== "settled" || row.result.verdict !== "succeeded")
        throw new Error("Expected the persisted retirement and its tombstone.");
      const { receipt } = row.result;
      if (!receipt.workspace) throw new Error("Expected the retired workspace in the removal receipt.");
      const failedCompletion = {
        ...row,
        result: {
          ...row.result,
          verdict: "failed",
          failure: { tag: "remove", reason: "changed" },
          receipt: {
            ...receipt,
            completed: [],
            workspace: { ...receipt.workspace, state: "stopped", reason: "changed" },
          },
        },
      } as const satisfies TargetRequest;
      if (variant === "completion is a failure")
        expect(Schema.is(TargetRequest)(failedCompletion)).toBe(true);
      const history = state.requests.filter((item) => item !== row);
      const duplicateIntent = { ...remoteRemove, scope: { ...owner, projectId: "another-project" } };
      const duplicate = { ...row, intent: duplicateIntent, digest: intentDigest(duplicateIntent) };
      const { tombstones, requests } = {
        "missing tombstone": { tombstones: [], requests: state.requests },
        "missing completion": { tombstones: [tombstone], requests: history },
        "completion is a failure": {
          tombstones: [tombstone],
          requests: [...history, failedCompletion],
        },
        "completion is a stop": {
          tombstones: [{ ...tombstone, completingRequest: stop.requestId, completingScope: owner }],
          requests: history,
        },
        "completion skipped staging cleanup": {
          tombstones: [tombstone],
          requests: [
            ...history,
            {
              ...row,
              result: { ...row.result, receipt: { ...row.result.receipt, completed: ["destroy", "prune"] } },
            },
          ],
        },
        "wrong request scope": {
          tombstones: [{ ...tombstone, completingScope: owner }],
          requests: state.requests,
        },
        "wrong workspace scope": {
          tombstones: [{ ...tombstone, scope: h.scope }],
          requests: state.requests,
        },
        "wrong workspace ID": {
          tombstones: [{ ...tombstone, id: "other" }],
          requests: state.requests,
        },
        "duplicate success in a second scope": {
          tombstones: [tombstone],
          requests: [...state.requests, duplicate],
        },
      }[variant];
      yield* corrupt(bucket.path, { ...state, requests, tombstones });

      expect(yield* Effect.result(bucket.get)).toMatchObject(decodeFailure);
    }),
  ),
);
