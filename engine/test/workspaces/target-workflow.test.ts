import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError, WorkspaceRemoveRefusedError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";
import type { RemovalGuard } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const crash = () =>
  new StateStoreError({ reason: "io", operation: "mutate", remediation: "Resume the request." });

test("objects that arrive another way end a resumed create's need for a second upload", () =>
  check(
    Effect.gen(function* () {
      let present = false;
      let checkouts = 0;
      let uploads = 0;
      const h = yield* fixture({
        probeSource: () =>
          Effect.sync(() => (present ? { objects: "present" } : { objects: "missing", have: [] })),
        before: ({ entry }) => (entry.step === "checkout" && !present ? Effect.fail(crash()) : Effect.void),
        after: ({ entry }) =>
          Effect.sync(() => {
            if (entry.step === "checkout") checkouts += 1;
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
        completed: ["checkout", "activate"],
      });
      expect(checkouts).toBe(1);
      expect(uploads).toBe(1);
    }),
  ));

const inspected = (digit: string): RemovalGuard => ({
  _tag: "Inspected",
  inspectionDigest: digit.repeat(64),
});
const absent: RemovalGuard = { _tag: "Absent" };

test.each([
  { crashed: "destroy", first: inspected("a"), later: inspected("b"), what: "gained a commit" },
  { crashed: "destroy", first: inspected("a"), later: absent, what: "was moved away" },
  { crashed: "destroy", first: absent, later: inspected("a"), what: "was put back" },
  { crashed: "prune", first: inspected("a"), later: inspected("b"), what: "gained a commit" },
  { crashed: "prune", first: inspected("a"), later: absent, what: "was moved away" },
] as const)("a removal interrupted before its $crashed finishes after its folder $what", (scenario) =>
  check(
    Effect.gen(function* () {
      let interrupted = false;
      const performed: [string, RemovalGuard | undefined][] = [];
      const h = yield* fixture({
        guards: () => Effect.sync(() => (interrupted ? scenario.later : scenario.first)),
        before: ({ entry }) => {
          if (entry.step !== scenario.crashed || interrupted) return Effect.void;
          interrupted = true;
          return Effect.fail(crash());
        },
        after: ({ entry, intent, removal }) =>
          Effect.sync(() => {
            if (intent.method === "remove") performed.push([entry.step, removal]);
          }),
      });
      const { workspaceId, name, machine, scope } = h.create("one");
      const base = { workspaceId, name, machine, scope };
      yield* h.run(h.create("one"));
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });

      expect(yield* h.run(remove)).toMatchObject({ delivery: "settled", completed: ["destroy", "prune"] });
      expect(performed).toEqual([
        ["destroy", scenario.crashed === "destroy" ? scenario.later : scenario.first],
        ["prune", scenario.later],
      ]);
    }),
  ),
);

test("an interrupted removal deletes nothing while its fresh guard refuses, then continues", () =>
  check(
    Effect.gen(function* () {
      let crashed = false;
      let dirty = false;
      const h = yield* fixture({
        guards: () =>
          Effect.suspend(() =>
            dirty
              ? Effect.fail(
                  new WorkspaceRemoveRefusedError({
                    reason: "dirty",
                    message: "The workspace has uncommitted changes.",
                    remediation: "Commit or discard them.",
                  }),
                )
              : Effect.succeed(inspected("a")),
          ),
        before: ({ entry }) => {
          if (entry.step !== "destroy" || crashed) return Effect.void;
          crashed = true;
          dirty = true;
          return Effect.fail(crash());
        },
      });
      const { workspaceId, name, machine, scope } = h.create("one");
      const base = { workspaceId, name, machine, scope };
      yield* h.run(h.create("one"));
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
      const remove = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;
      yield* Effect.result(h.run(remove));

      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "dirty",
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        },
      });
      expect([...h.deleted]).toEqual([]);
      expect([...h.checkouts]).toEqual(["one"]);

      dirty = false;
      expect(yield* h.run(remove)).toMatchObject({ delivery: "settled", completed: ["destroy", "prune"] });
    }),
  ));

test("a resumed create names the folder in its way before it asks for an upload", () =>
  check(
    Effect.gen(function* () {
      let occupied = false;
      let uploads = 0;
      const h = yield* fixture({
        probeSource: () => Effect.succeed({ objects: "missing", have: [] }),
        before: ({ entry }) => {
          if (entry.step !== "checkout" || uploads > 1) return Effect.void;
          occupied = true;
          return Effect.fail(crash());
        },
        evidence: ({ entry }) =>
          entry.step === "checkout" && occupied
            ? Effect.fail(
                new WorkspaceRequestError({
                  reason: "name-in-use",
                  message: "Another folder is at the workspace's path.",
                  remediation: "Move it, then resume.",
                }),
              )
            : undefined,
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
      yield* Effect.result(dispatch);

      expect(yield* Effect.result(dispatch)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "WorkspaceRequestError",
          reason: "name-in-use",
          remediation: expect.stringContaining("Move that folder or link away"),
          context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
        },
      });
      expect(uploads).toBe(1);

      occupied = false;
      expect(yield* dispatch).toMatchObject({ completed: ["checkout", "activate"] });
    }),
  ));

test.each(["checkout", "activate", "stop"] as const)(
  "out-of-contract incomplete evidence for %s leaves the step unperformed",
  (step) =>
    check(
      Effect.gen(function* () {
        let performed = 0;
        const h = yield* fixture({
          before: ({ entry }) => {
            if (entry.step !== step) return Effect.void;
            performed += 1;
            return performed === 1 ? Effect.fail(crash()) : Effect.void;
          },
          evidence: ({ entry }) =>
            entry.step === step
              ? Effect.succeed({ outcome: "incomplete", step: "destroy" as const })
              : undefined,
        });
        const intent =
          step === "stop"
            ? (() => {
                const create = h.create("one");
                return {
                  workspaceId: create.workspaceId,
                  name: create.name,
                  machine: create.machine,
                  scope: create.scope,
                  method: "stop" as const,
                  requestId: "stop-one",
                  generation: 1,
                };
              })()
            : h.create("one");
        if (step === "stop") yield* h.run(h.create("one"));

        expect(yield* Effect.result(h.run(intent))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError", reason: "io" },
        });
        expect(yield* Effect.result(h.run(intent))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceUncertainError", reason: "outcome-unknown" },
        });
        expect(performed).toBe(1);
      }),
    ),
);
