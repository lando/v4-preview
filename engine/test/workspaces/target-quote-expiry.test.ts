import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type {
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;

test.each([
  { stop: "unacknowledged", observation: { runtime: "running" }, reclaimable: false },
  { stop: "unacknowledged", observation: { runtime: "stopped", drained: true }, reclaimable: false },
  { stop: "confirmed", observation: { runtime: "running" }, reclaimable: false },
  { stop: "confirmed", observation: { runtime: "stopped", drained: false }, reclaimable: false },
  { stop: "confirmed", observation: { runtime: "stopped", drained: true }, reclaimable: true },
  { stop: "not attempted", observation: { runtime: "stopped", drained: false }, reclaimable: false },
  { stop: "not attempted", observation: { runtime: "stopped", drained: true }, reclaimable: true },
] as const)(
  "quote accounts for an expiry stop that is $stop with runtime $observation.runtime (release: $reclaimable)",
  ({ stop, observation, reclaimable }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.target.setBudget({ cpus: 2, memoryBytes: 4 * GiB });
        const existing = { ...h.create("one"), cpus: 1, memoryBytes: GiB, ttlMs: 1000 };
        yield* h.run(existing);
        let observed: WorkspaceObservation = { runtime: "running" };
        let dispatches = 0;
        const lifecycle: WorkspaceLifecycleCapability = {
          perform: () =>
            Effect.gen(function* () {
              dispatches += 1;
              if (stop === "unacknowledged") {
                return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
              }
              observed = { runtime: "stopped", drained: false };
              return { step: "stop" };
            }),
          evidence: () => Effect.die(new Error("Quote must not request stop evidence.")),
          resolveMaintenanceStop: () => Effect.die(new Error("Quote must not resolve a maintenance stop.")),
          observe: () => Effect.sync(() => observed),
          authorizeStart: () => Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
          guardRemoval: () => Effect.die(new Error("Quote must not check removal guards.")),
        };
        const target = yield* makeWorkspaceTarget({
          lifecycle,
          sampleHeadroom: Effect.succeed({ availableMemoryBytes: GiB }),
        }).pipe(Effect.provide(h.storeContext));
        yield* TestClock.adjust("1 second");
        if (stop !== "not attempted") {
          const { name, machine, scope, workspaceId } = existing;
          const intent = {
            method: "stop",
            requestId: "stop",
            generation: 1,
            name,
            machine,
            scope,
            workspaceId,
          } as const;
          expect(
            yield* Effect.result(target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) })),
          ).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
        }
        observed = observation;
        const snapshot = Effect.promise(async () => {
          const path = join(h.root, "workspaces", "target.json");
          const { ino, mtimeMs, ctimeMs } = await stat(path);
          return { ino, mtimeMs, ctimeMs, contents: await readFile(path, "utf8") };
        });
        const before = yield* snapshot;
        const candidate = { ...h.create("two"), cpus: 2, memoryBytes: GiB };

        const budget = yield* target.quote({ origin: h.origin, intent: candidate });
        const ram = yield* target.quote({
          origin: h.origin,
          intent: { ...candidate, cpus: 1, memoryBytes: 2 * GiB },
        });

        const reclaim = { cpus: reclaimable ? 1 : 0, memoryBytes: reclaimable ? GiB : 0 };
        expect(ram.candidates).toMatchObject([
          {
            verdict: "refused",
            reason: "host-pressure",
            reclaimable: reclaim,
            headroom: { effectiveAvailableMemoryBytes: GiB },
          },
        ]);
        expect(budget.candidates).toMatchObject([
          {
            verdict: reclaimable ? "fits-after-reconcile" : "refused",
            reason: "over-budget",
            reclaimable: reclaim,
          },
        ]);
        expect(yield* snapshot).toEqual(before);
        expect(dispatches).toBe(stop === "not attempted" ? 0 : 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
