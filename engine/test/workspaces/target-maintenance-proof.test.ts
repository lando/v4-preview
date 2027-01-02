import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  { proof: "not-applied", afterProof: "running" },
  { proof: "not-applied", afterProof: "unknown" },
  { proof: "complete", afterProof: "unknown" },
] as const)(
  "a $proof maintenance stop uses the $afterProof runtime after resolution, not stale quiescence",
  ({ proof, afterProof }) =>
    Effect.gen(function* () {
      let observed: WorkspaceObservation = { runtime: "running" };
      const performed: string[] = [];
      const resolved: string[] = [];
      const { run, create, target, origin, scope } = yield* fixture({
        observe: ({ id }) => (id === "expiring" ? Effect.succeed(observed) : undefined),
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== "stop") return;
            performed.push(entry.token);
            if (performed.length === 1)
              return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
          }),
        after: ({ entry }) =>
          Effect.sync(() => {
            if (entry.step === "stop") observed = { runtime: "stopped", drained: true };
          }),
        resolveMaintenanceStop: ({ entry }) =>
          Effect.sync(() => {
            resolved.push(entry.token);
            observed =
              resolved.length === 1 ? { runtime: afterProof } : { runtime: "stopped", drained: true };
            return proof === "complete"
              ? { outcome: "complete", completed: { step: "stop" } }
              : { outcome: "not-applied" };
          }),
      });
      yield* target.setBudget({ cpus: 1, memoryBytes: 4 * 1024 ** 3 });
      const existing = { ...create("expiring"), ttlMs: 1000 };
      yield* run(existing);
      yield* TestClock.adjust("1 second");
      expect(yield* Effect.result(run(create("first")))).toMatchObject({
        failure: { reason: "over-budget" },
      });
      const [token] = performed;
      expect(performed).toHaveLength(1);
      if (token === undefined) return yield* Effect.die("missing maintenance stop token");
      expect(resolved).toEqual([]);

      observed = { runtime: "stopped", drained: true };
      const next = yield* Effect.result(run(create("next")));
      const selection = { origin, scope, workspaceId: existing.workspaceId };
      expect(resolved).toEqual([token]);
      if (afterProof === "running") {
        expect(performed).toEqual([token, token]);
        expect(next).toMatchObject({ success: { delivery: "settled" } });
      } else {
        expect(next).toMatchObject({ failure: { reason: "over-budget" } });
        expect(performed).toEqual([token]);
        expect((yield* target.status(selection)).workspace).toMatchObject({
          generation: 1,
          expired: true,
          claim: { cpus: 1 },
        });

        observed = { runtime: "stopped", drained: true };
        expect(yield* run(create("retry"))).toMatchObject({ delivery: "settled" });
        expect(resolved).toEqual(proof === "not-applied" ? [token, token] : [token]);
        expect(performed).toEqual([token]);
      }
      const status = yield* target.status(selection);
      expect(status.workspace).toMatchObject({ state: "stopped", generation: 1, expired: false });
      expect(status.workspace?.claim).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);
