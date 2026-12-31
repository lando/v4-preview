import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { makeInput } from "../../src/workspaces/admission.ts";
import { admit } from "../../src/workspaces/admit.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { fixture } from "./target-fixture.ts";

const protocolRefusal = {
  _tag: "Failure",
  failure: { _tag: "WorkspaceMachineError", reason: "protocol" },
};

const retirement = ({ workspaceId, name, scope, machine }: WorkspaceIntent) =>
  [
    { workspaceId, name, scope, machine, method: "stop", requestId: `stop-${name}`, generation: 1 },
    { workspaceId, name, scope, machine, method: "remove", requestId: `remove-${name}`, generation: 2 },
  ] as const;

test.each(["con", "nul", "CoN", "NuL", "CON.txt", "NUL.", ".", ".."])(
  "admission refuses workspace ID %s without poisoning target observations",
  (workspaceId) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      const unsafe = { ...h.create("unsafe"), workspaceId };
      const refused = yield* Effect.result(h.run(unsafe));

      expect(refused).toMatchObject(protocolRefusal);
      expect(yield* h.target.list({ origin: h.origin, scope: unsafe.scope })).toEqual([]);
      const quote = yield* h.target.quote({ origin: h.origin, intent: h.create("next") });
      expect(quote.candidates).toMatchObject([{ verdict: "fits" }]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("a portable workspace ID does not restrict the display name or request ID", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const intent = { ...h.create("safe-con"), name: "con", requestId: "NUL" };
    const { workspaceId, scope, name, requestId } = intent;
    const selection = { origin: h.origin, scope, workspaceId };

    expect(yield* h.run(intent)).toMatchObject({ workspaceId, requestId, delivery: "settled" });
    expect(yield* h.target.status({ ...selection, requestId })).toMatchObject({
      workspace: { workspaceId, name, state: "running" },
      pending: { requestId, delivery: "settled", outcome: "success" },
    });
    expect(yield* h.target.list(selection)).toMatchObject([{ workspaceId, name }]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["running", "removed"] as const)(
  "admission preserves the ID of a %s workspace and refuses a case variant",
  (state) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      const first = { ...h.create("first"), workspaceId: "ws_ABC" };
      const variant = { ...h.create("second"), workspaceId: "ws_abc" };
      expect(yield* h.run(first)).toMatchObject({ workspaceId: "ws_ABC", delivery: "settled" });
      if (state === "removed") {
        for (const intent of retirement(first)) yield* h.run(intent);
      }

      expect(yield* Effect.result(h.run(variant))).toMatchObject(protocolRefusal);
      const foreign = { ...variant, scope: { ...variant.scope, projectId: "another-project" } };
      expect(yield* Effect.result(h.run(foreign))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "WorkspaceMachineError", reason: "denied", denial: "unknown-workspace" },
      });
      const rows = yield* h.target.list({ origin: h.origin, scope: first.scope });
      expect(
        rows.map(({ workspaceId, name, state: observed }) => ({ workspaceId, name, state: observed })),
      ).toEqual(state === "removed" ? [] : [{ workspaceId: "ws_ABC", name: "first", state: "running" }]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("competing prepared creates can admit only one owner of a case-folded ID", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const intents = [
      { ...h.create("first"), workspaceId: "ws_ABC" },
      { ...h.create("second"), workspaceId: "ws_abc" },
    ] as const;
    const outcomes = yield* Effect.all(
      intents.map((intent) =>
        admit(bucket, makeInput(h.origin, intent), {
          preparation: { repository: h.repository, source: "present" },
          sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
          warnings: [],
        }),
      ),
      { concurrency: 2 },
    );

    expect(outcomes.map(({ _tag }) => _tag).sort()).toEqual(["Failed", "Work"]);
    expect(outcomes.find(({ _tag }) => _tag === "Failed")).toEqual({
      _tag: "Failed",
      failure: { tag: "machine", reason: "protocol" },
    });
    const winner = outcomes[0]?._tag === "Work" ? intents[0] : intents[1];
    expect((yield* bucket.get)?.workspaces.map(({ id }) => id)).toEqual([winner.workspaceId]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  ["live", "live"],
  ["live", "removed"],
  ["removed", "removed"],
] as const)("target state refuses a case collision between %s and %s owners", (firstState, secondState) =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    const empty = yield* bucket.get;
    if (empty === null) throw new Error("Expected the installed target.");
    const saveOwner = (intent: WorkspaceIntent, state: "live" | "removed") =>
      Effect.gen(function* () {
        yield* h.run(intent);
        if (state === "removed") {
          for (const request of retirement(intent)) yield* h.run(request);
        }
        const stored = yield* bucket.get;
        if (stored === null) throw new Error("Expected the persisted owner.");
        return stored;
      });
    const first = yield* saveOwner({ ...h.create("first"), workspaceId: "ws_ABC" }, firstState);
    yield* bucket.mutate(() => Effect.succeed({ _tag: "Set", value: empty, result: undefined }));
    const second = yield* saveOwner({ ...h.create("second"), workspaceId: "ws_abc" }, secondState);
    const merged = {
      ...first,
      workspaces: [...first.workspaces, ...second.workspaces],
      requests: [...first.requests, ...second.requests],
      tombstones: [...first.tombstones, ...second.tombstones],
    };
    yield* Effect.promise(() => writeFile(bucket.path, JSON.stringify({ version: 1, data: merged })));

    expect(yield* Effect.result(bucket.get)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "StateStoreError", reason: "decode" },
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);
