import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { method: "start", calls: ["stop", "activate"], state: "running" },
  { method: "stop", calls: ["stop", "stop"], state: "stopped" },
  { method: "remove", calls: ["stop", "guard", "destroy", "prune"], state: "removing" },
] as const)("a current $method still executes after TTL reconciliation", ({ method, calls, state }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const performed: string[] = [];
      const h = yield* fixture({
        before: ({ entry }) => Effect.sync(() => void performed.push(entry.step)),
        guards: () =>
          Effect.sync(() => {
            performed.push("guard");
            return { _tag: "Inspected", inspectionDigest: "b".repeat(64) } as const;
          }),
      });
      const { name, machine, scope, workspaceId } = h.create("one");
      yield* h.run({ ...h.create("one"), ttlMs: 1000 });
      performed.length = 0;
      yield* TestClock.adjust("1 second");

      expect(
        yield* Effect.result(
          h.run({ method, requestId: "current", generation: 1, name, machine, scope, workspaceId }),
        ),
      ).toMatchObject({
        _tag: "Success",
        success: { requestId: "current", delivery: "settled", workspace: { state, generation: 2 } },
      });
      expect(performed).toEqual([...calls]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ),
);

test.each(["complete", "unknown"] as const)(
  "expiry with %s token evidence keeps the claim until drained without repeating shutdown",
  (evidence) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observed: WorkspaceObservation | undefined;
        let stopCalls = 0;
        let proofUnavailable = evidence === "unknown";
        const h = yield* fixture({
          uncertainEvidenceFor: (step) => step === "stop" && proofUnavailable,
          observe: ({ id }) => (id === "one" && observed ? Effect.succeed(observed) : undefined),
          after: ({ workspace, entry }) =>
            Effect.gen(function* () {
              if (workspace.id !== "one" || entry.step !== "stop") return;
              stopCalls += 1;
              observed = { runtime: "stopped", drained: false };
              return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
            }),
        });
        yield* h.target.setBudget({ cpus: 4, memoryBytes: 16 * 1024 ** 3 });
        const { name, machine, scope, workspaceId } = h.create("one");
        const userRequest = {
          method: "start",
          requestId: "current",
          generation: 1,
          name,
          machine,
          scope,
          workspaceId,
        } as const;
        yield* h.run({ ...h.create("one"), ttlMs: 1000, cpus: 1 });
        yield* TestClock.adjust("1 second");

        const blocked = yield* Effect.result(h.run(userRequest));
        expect(blocked).toMatchObject({
          _tag: "Failure",
          failure: { reason: "busy", context: { receipt: { requestId: "current", delivery: "unknown" } } },
        });
        expect(
          yield* Effect.result(h.run({ ...userRequest, requestId: "stale", generation: 0 })),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "stale" } });
        const other = h.create("other");
        const unrelated = yield* h.run({ ...other, cpus: 3 });
        expect(unrelated.warnings).toEqual(["reconcile-failed"]);
        expect(stopCalls).toBe(1);
        const selection = { origin: h.origin, scope, workspaceId };
        const pending = yield* h.target.status(selection);
        expect(pending.workspace).toMatchObject({ generation: 1, claim: { cpus: 1 } });
        expect(pending.pending).toBeUndefined();
        expect(pending.workspace?.pending).toBeUndefined();

        observed = { runtime: "stopped", drained: true };
        const retry = h.run({ ...h.create("third"), cpus: 1 });
        if (evidence === "unknown") {
          expect(yield* Effect.result(retry)).toMatchObject({
            _tag: "Failure",
            failure: { reason: "over-budget" },
          });
          expect((yield* h.target.status(selection)).workspace).toMatchObject({
            generation: 1,
            claim: { cpus: 1 },
          });

          proofUnavailable = false;
          const recovered = yield* h.run({ ...h.create("fourth"), cpus: 1 });
          expect(recovered.workspace).toMatchObject({ state: "running", claim: { cpus: 1 } });
          expect(recovered.warnings).toBeUndefined();
          const settled = yield* h.target.status(selection);
          expect(settled.workspace).toMatchObject({ state: "stopped", generation: 1 });
          expect(settled.workspace?.claim).toBeUndefined();
        } else {
          yield* retry;
          yield* h.run({
            method: "stop",
            requestId: "stop-other",
            workspaceId: other.workspaceId,
            name: other.name,
            machine,
            scope,
            generation: 1,
          });
          observed = undefined;
          expect(yield* h.run(userRequest)).toMatchObject({
            delivery: "settled",
            workspace: { state: "running", generation: 2 },
          });
        }
        expect(stopCalls).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test("an unrelated mutation retries expiry after proof that shutdown was never applied", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const attempted: string[] = [];
      const h = yield* fixture({
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== "stop") return;
            attempted.push(entry.token);
            if (attempted.length === 1) {
              return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
            }
          }),
      });
      const { name, scope, machine, workspaceId } = h.create("one");
      yield* h.run({ ...h.create("one"), ttlMs: 1000, cpus: 2 });
      yield* TestClock.adjust("1 second");
      expect((yield* h.run({ ...h.create("other"), cpus: 2 })).warnings).toEqual(["reconcile-failed"]);
      expect(h.running.has(workspaceId)).toBe(true);

      yield* h.run({ ...h.create("third"), cpus: 2 });

      expect(attempted).toHaveLength(2);
      expect(new Set(attempted).size).toBe(1);
      expect(h.running.has(workspaceId)).toBe(false);
      expect(
        yield* h.run({
          method: "stop",
          requestId: "current",
          generation: 1,
          name,
          scope,
          machine,
          workspaceId,
        }),
      ).toMatchObject({ delivery: "settled", workspace: { state: "stopped", generation: 2 } });
      expect(attempted).toHaveLength(3);
      expect(new Set(attempted).size).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("quiescence does not resolve a pending user stop with unknown token evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let stopCalls = 0;
      const h = yield* fixture({
        uncertainEvidenceFor: "stop",
        after: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== "stop") return;
            stopCalls += 1;
            return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
          }),
      });
      const { name, scope, machine, workspaceId } = h.create("one");
      yield* h.run(h.create("one"));
      const stop = {
        method: "stop",
        requestId: "user-stop",
        generation: 1,
        name,
        scope,
        machine,
        workspaceId,
      } as const;
      expect(yield* Effect.result(h.run(stop))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "io" },
      });
      expect(h.running.has(workspaceId)).toBe(false);

      expect(yield* Effect.result(h.run(stop))).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: "outcome-unknown",
          context: { receipt: { requestId: "user-stop", delivery: "unfinished" } },
        },
      });
      expect(stopCalls).toBe(1);
    }).pipe(Effect.scoped),
  ));
