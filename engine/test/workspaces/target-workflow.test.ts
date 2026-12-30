import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const crash = () =>
  new StateStoreError({ reason: "io", operation: "mutate", remediation: "Resume the request." });

test("objects arriving independently do not turn a pending import into a create without import", () =>
  check(
    Effect.gen(function* () {
      let present = false;
      let imports = 0;
      let uploads = 0;
      const h = yield* fixture({
        probeSource: () =>
          Effect.sync(() => (present ? { objects: "present" } : { objects: "missing", have: [] })),
        before: ({ entry }) => (entry.step === "import" && !present ? Effect.fail(crash()) : Effect.void),
        after: ({ entry }) =>
          Effect.sync(() => {
            if (entry.step === "import") imports += 1;
          }),
      });
      const intent = { ...h.create("one"), noTransfer: false };
      const dispatch = h.target.mutate({
        origin: h.origin,
        intent,
        digest: intentDigest(intent),
        receive: () =>
          Effect.sync(() => {
            uploads += 1;
            return { bytes: 1, sha256: sha256Hex("a") };
          }),
      });
      expect(yield* Effect.result(dispatch)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      present = true;

      expect(yield* dispatch).toMatchObject({
        completed: ["import", "worktree", "clear-staging", "activate"],
      });
      expect(imports).toBe(1);
      expect(uploads).toBe(1);
    }),
  ));

test("an absent removal admitted for staging cleanup does not adopt a replacement checkout", () =>
  check(
    Effect.gen(function* () {
      let absent = true;
      let interrupted = true;
      const h = yield* fixture({
        guards: () =>
          Effect.sync(() =>
            absent
              ? { _tag: "Absent", proofDigest: "c".repeat(64) }
              : { _tag: "Inspected", inspectionDigest: "b".repeat(64) },
          ),
        before: ({ entry, intent }) => {
          if (intent.method !== "remove" || entry.step !== "clear-staging" || !interrupted)
            return Effect.void;
          interrupted = false;
          return Effect.fail(crash());
        },
      });
      const create = h.create("one");
      const { workspaceId, name, machine, scope } = create;
      const base = { workspaceId, name, machine, scope };
      yield* h.run(create);
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
      h.worktrees.delete(workspaceId);
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      absent = false;
      h.worktrees.add(workspaceId);

      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "outcome-unknown",
          context: { receipt: { delivery: "unfinished", completed: [] } },
        },
      });
      expect([...h.deleted]).toEqual([]);
      expect([...h.worktrees]).toEqual([workspaceId]);
    }),
  ));
