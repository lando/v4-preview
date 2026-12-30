import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const ackLost = () =>
  new StateStoreError({ reason: "io", operation: "mutate", remediation: "Resume the request." });
const decodeFailure = { _tag: "Failure", failure: { _tag: "StateStoreError", reason: "decode" } };
const writeJournal = (path: string, data: unknown) =>
  Effect.promise(() => writeFile(path, JSON.stringify({ version: 1, data })));
const stoppedWorkspace = (h: Effect.Success<ReturnType<typeof fixture>>) =>
  Effect.gen(function* () {
    const create = h.create("one");
    const { workspaceId, name, machine, scope } = create;
    const base = { workspaceId, name, machine, scope };
    yield* h.run(create);
    yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
    return base;
  });

test.each([
  ["a completed but still pending destroy", { completed: ["destroy", "prune", "clear-staging"] }],
  ["the unchosen absence prefix", { completed: ["clear-staging"], pending: undefined }],
  ["a pending destroy with no guard evidence", { pending: { step: "destroy", token: "pending" } }],
] as const)("a remove with %s cannot alter live resources or settle", (_, changes) =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        before: ({ entry }) => (entry.step === "destroy" ? Effect.fail(ackLost()) : Effect.void),
      });
      const base = yield* stoppedWorkspace(h);
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
      const state = yield* bucket.get;
      if (!state) throw new Error("Expected a journal from the interrupted remove.");
      yield* writeJournal(bucket.path, {
        ...state,
        requests: state.requests.map((row) =>
          row.intent.requestId === remove.requestId ? { ...row, result: { ...row.result, ...changes } } : row,
        ),
      });
      const bytes = yield* Effect.promise(() => readFile(bucket.path, "utf8"));

      const resumed = yield* Effect.result(h.run(remove));

      expect([...h.worktrees]).toEqual(["one"]);
      expect([...h.deleted]).toEqual([]);
      expect(resumed).toMatchObject(decodeFailure);
      expect(yield* Effect.promise(() => readFile(bucket.path, "utf8"))).toBe(bytes);
    }),
  ),
);

test.each([
  ["steps from a different method", { completed: ["stop"] }],
  ["reordered steps", { completed: ["clear-staging", "worktree"] }],
  ["duplicate steps", { completed: ["worktree", "worktree"] }],
  ["a skipped required step", { completed: ["worktree", "activate"], pending: undefined }],
  ["an import for a no-transfer create", { completed: ["import", "worktree", "clear-staging"] }],
  ["an out-of-order pending step", { pending: { step: "clear-staging", token: "pending" } }],
  ["a pending step from a different method", { pending: { step: "stop", token: "pending" } }],
  [
    "guard evidence on activation",
    { pending: { step: "activate", token: "pending", guardDigest: "b".repeat(64) } },
  ],
  ["unfenced generation", { generation: 2 }],
] as const)("the disk-backed journal rejects %s", (_, changes) =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        before: ({ entry }) => (entry.step === "activate" ? Effect.fail(ackLost()) : Effect.void),
      });
      const intent = h.create("one");
      yield* Effect.result(h.run(intent));
      const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
      const state = yield* bucket.get;
      if (state?.requests[0]?.result.state !== "in-flight")
        throw new Error("Expected an interrupted create journal.");
      expect(state.requests[0].result.completed).toEqual(["worktree", "clear-staging"]);
      yield* writeJournal(bucket.path, {
        ...state,
        workspaces: state.workspaces.map((item) => ({
          ...item,
          ...("generation" in changes ? { generation: changes.generation } : {}),
        })),
        requests: state.requests.map((row) => ({ ...row, result: { ...row.result, ...changes } })),
      });

      expect(yield* Effect.result(bucket.get)).toMatchObject(decodeFailure);
    }),
  ),
);

test.each(["worktree", "activate"] as const)(
  "the live create journal rejects confirmed %s without its durable evidence",
  (step) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          before: ({ entry }) => (entry.step === "activate" ? Effect.fail(ackLost()) : Effect.void),
        });
        yield* Effect.result(h.run(h.create("one")));
        const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
        const state = yield* bucket.get;
        if (state?.requests[0]?.result.state !== "in-flight")
          throw new Error("Expected an interrupted create journal.");
        yield* writeJournal(bucket.path, {
          ...state,
          ...(step === "worktree"
            ? { workspaces: state.workspaces.map(({ worktree: _pin, ...item }) => item) }
            : {
                requests: state.requests.map((row) => ({
                  ...row,
                  result: {
                    ...row.result,
                    completed: ["worktree", "clear-staging", "activate"],
                    pending: undefined,
                  },
                })),
              }),
        });

        expect(yield* Effect.result(bucket.get)).toMatchObject(decodeFailure);
      }),
    ),
);

test("a completed activation persists a dotted service and reports it after rereading the journal", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const base = yield* stoppedWorkspace(h);
      let activated = false;
      const lifecycle: WorkspaceLifecycleCapability = {
        perform: () =>
          Effect.sync(() => {
            activated = true;
            return {
              step: "activate",
              activation: { enforcement: "per-container", trust: "none-required", services: ["8.3"] },
            } as const;
          }),
        observe: () =>
          Effect.succeed(activated ? { runtime: "running" } : { runtime: "stopped", drained: true }),
        evidence: () => Effect.succeed({ outcome: "unknown" }),
        resolveMaintenanceStop: () => Effect.die(new Error("Maintenance stop is not part of this fixture.")),
        guardRemoval: () => Effect.die(new Error("Removal is not part of this fixture.")),
        authorizeStart: () => Effect.void,
        authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
      };
      const target = yield* makeWorkspaceTarget({
        lifecycle,
        sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
      }).pipe(Effect.provide(h.storeContext));
      const intent = { ...base, method: "start", requestId: "start-one", generation: 2 } as const;

      yield* target.mutate({ intent, digest: intentDigest(intent), origin: h.origin });

      expect(yield* target.status({ ...base, origin: h.origin })).toMatchObject({
        workspace: { state: "running", services: ["8.3"] },
      });
    }),
  ));

test.each(["already absent", "absent after destroy"] as const)(
  "a remove %s resumes its staging cleanup without requiring a prune",
  (mode) =>
    check(
      Effect.gen(function* () {
        let absent = mode === "already absent";
        let crashCleanup = true;
        const h = yield* fixture({
          guards: () =>
            Effect.succeed(
              absent
                ? { _tag: "Absent", proofDigest: "c".repeat(64) }
                : { _tag: "Inspected", inspectionDigest: "b".repeat(64) },
            ),
          before: ({ entry, intent }) => {
            if (intent.method !== "remove" || entry.step !== "clear-staging" || !crashCleanup)
              return Effect.void;
            crashCleanup = false;
            return Effect.fail(ackLost());
          },
          after: ({ entry }) => {
            if (entry.step !== "destroy") return Effect.void;
            absent = true;
            h.worktrees.delete("one");
            return Effect.fail(ackLost());
          },
        });
        const base = yield* stoppedWorkspace(h);
        if (absent) h.worktrees.delete(base.workspaceId);
        const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;

        if (mode === "absent after destroy") {
          expect(yield* Effect.result(h.run(remove))).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError", reason: "io" },
          });
        }
        expect(yield* Effect.result(h.run(remove))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "io" },
        });

        expect(yield* h.run(remove)).toMatchObject({
          delivery: "settled",
          completed: mode === "already absent" ? ["clear-staging"] : ["destroy", "clear-staging"],
        });
        expect([...h.worktrees]).toEqual([]);
      }),
    ),
);

test("a superseded create checkpoint does not constrain later workspace evidence", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        before: ({ entry, intent }) =>
          intent.method === "create" && entry.step === "activate" ? Effect.fail(ackLost()) : Effect.void,
      });
      const create = h.create("one");
      const { workspaceId, name, machine, scope } = create;
      expect(yield* Effect.result(h.run(create))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      yield* h.run({
        workspaceId,
        name,
        machine,
        scope,
        method: "stop",
        requestId: "stop-one",
        generation: 1,
      });

      expect(
        yield* h.run({
          workspaceId,
          name,
          machine,
          scope,
          method: "start",
          requestId: "start-one",
          generation: 2,
        }),
      ).toMatchObject({ workspace: { state: "running", generation: 3, services: ["app"] } });
      expect(yield* Effect.result(h.run(create))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "stale" },
      });
    }),
  ));
