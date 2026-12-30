import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { proof: "acknowledged", restarted: true, stops: 2 },
  { proof: "recovered", restarted: true, stops: 2 },
  { proof: "unknown", restarted: true, stops: 1 },
  { proof: "acknowledged", restarted: false, stops: 1 },
] as const)(
  "expiry after a $proof stop with out-of-band restart=$restarted dispatches $stops total stops",
  ({ proof, restarted, stops }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observed: WorkspaceObservation | undefined;
        const tokens: string[] = [];
        const h = yield* fixture({
          ...(proof === "unknown" ? { uncertainEvidenceFor: "stop" } : {}),
          observe: ({ id }) => (id === "one" && observed ? Effect.succeed(observed) : undefined),
          after: ({ workspace, entry }) =>
            Effect.gen(function* () {
              if (workspace.id !== "one" || entry.step !== "stop") return;
              tokens.push(entry.token);
              observed = { runtime: "stopped", drained: tokens.length > 1 };
              if (tokens.length === 1 && proof !== "acknowledged") {
                return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
              }
            }),
        });
        const existing = { ...h.create("one"), ttlMs: 1000, cpus: 1 };
        yield* h.run(existing);
        const selection = { origin: h.origin, scope: h.scope, workspaceId: existing.workspaceId };
        yield* TestClock.adjust("1 second");
        const first = yield* h.run({ ...h.create("first"), cpus: 1 });
        expect(first.warnings).toEqual(["reconcile-failed"]);
        expect(tokens).toHaveLength(1);
        expect(h.running.has(existing.workspaceId)).toBe(false);
        expect((yield* h.target.status(selection)).workspace).toMatchObject({
          generation: 1,
          expiresAt: "1970-01-01T00:00:01.000Z",
          claim: { cpus: 1 },
        });
        if (restarted) {
          h.running.add(existing.workspaceId);
          observed = undefined;
        }
        if (proof === "recovered") {
          const confirming = yield* h.run({ ...h.create("confirming"), cpus: 1 });
          expect(confirming.warnings).toEqual(["reconcile-failed"]);
          expect(tokens).toHaveLength(1);
          expect(h.running.has(existing.workspaceId)).toBe(true);
        }

        const retry = yield* h.run({ ...h.create("retry"), cpus: 1 });

        expect(retry.warnings).toEqual(stops === 2 ? undefined : ["reconcile-failed"]);
        expect(tokens).toHaveLength(stops);
        expect(new Set(tokens).size).toBe(stops);
        if (stops === 2) {
          expect(h.running.has(existing.workspaceId)).toBe(false);
          const status = yield* h.target.status(selection);
          expect(status.workspace).toMatchObject({ state: "stopped", generation: 1, expired: false });
          expect(status.workspace?.claim).toBeUndefined();
          expect(status.workspace?.expiresAt).toBeUndefined();
        } else {
          expect(h.running.has(existing.workspaceId)).toBe(restarted);
          expect((yield* h.target.status(selection)).workspace).toMatchObject({
            generation: 1,
            expiresAt: "1970-01-01T00:00:01.000Z",
            claim: { cpus: 1 },
          });
        }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test.each([
  { afterFence: "stopped", beforeFence: { runtime: "running" } },
  { afterFence: "running", beforeFence: { runtime: "stopped", drained: true } },
] as const)(
  "expiry fences the original token and accounts for the $afterFence runtime observed after fencing",
  ({ afterFence, beforeFence }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observed: WorkspaceObservation = { runtime: "running" };
        const performed: string[] = [];
        const resolved: string[] = [];
        const h = yield* fixture({
          uncertainEvidenceFor: "stop",
          observe: ({ id }) => (id === "one" ? Effect.succeed(observed) : undefined),
          before: ({ entry }) =>
            Effect.gen(function* () {
              if (entry.step !== "stop") return;
              performed.push(entry.token);
              return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
            }),
          resolveMaintenanceStop: ({ entry }) =>
            Effect.sync(() => {
              resolved.push(entry.token);
              observed =
                afterFence === "stopped" ? { runtime: "stopped", drained: true } : { runtime: "running" };
              return { outcome: "complete", completed: { step: "stop" } };
            }),
        });
        yield* h.target.setBudget({ cpus: 1, memoryBytes: 4 * 1024 ** 3 });
        const existing = { ...h.create("one"), ttlMs: 1000 };
        yield* h.run(existing);
        yield* TestClock.adjust("1 second");

        expect(yield* Effect.result(h.run(h.create("first")))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "over-budget" },
        });
        expect(resolved).toEqual([]);

        observed = beforeFence;
        const second = yield* Effect.result(h.run(h.create("second")));
        expect(performed).toHaveLength(1);
        expect(resolved).toEqual(performed);
        expect(second).toMatchObject(
          afterFence === "stopped"
            ? { _tag: "Success", success: { workspace: { state: "running" } } }
            : { _tag: "Failure", failure: { reason: "over-budget" } },
        );
        const status = yield* h.target.status({
          origin: h.origin,
          scope: h.scope,
          workspaceId: existing.workspaceId,
        });
        expect(status.workspace).toMatchObject({ state: afterFence, generation: 1 });
        expect(status.workspace?.claim?.cpus).toBe(afterFence === "stopped" ? undefined : 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
