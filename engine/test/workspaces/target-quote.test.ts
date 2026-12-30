import { expect, test } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveLandoRoots } from "@lando/paths";
import { StateStoreError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type {
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;
const snapshot = async (root: string) => {
  const file = async (path: string) => {
    const { ino, mtimeMs, ctimeMs } = await stat(path);
    return { ino, mtimeMs, ctimeMs, contents: await readFile(path, "utf8") };
  };
  const locks = join(root, "operation-locks");
  const { mtimeMs, ctimeMs } = await stat(locks);
  const names = (await readdir(locks)).sort();
  return {
    target: await file(join(root, "workspaces", "target.json")),
    lockDirectory: { mtimeMs, ctimeMs },
    sentinels: await Promise.all(names.map(async (name) => [name, await file(join(locks, name))] as const)),
  };
};

test.each(["expired running", "stopped partial"] as const)(
  "quote excludes a locked %s claim and reclaims it after release without writing",
  (phase) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let stall = false;
          const h = yield* fixture({
            observe: () => (stall ? Effect.never : undefined),
            after: ({ entry }) =>
              phase === "stopped partial" && entry.step === "activate"
                ? Effect.fail(
                    new WorkspaceUncertainError({
                      reason: "outcome-unknown",
                      message: "Simulated interrupted activation acknowledgement.",
                      remediation: "Inspect the activation before retrying.",
                    }),
                  )
                : Effect.void,
          });
          yield* h.target.setBudget({ cpus: 1, memoryBytes: GiB });
          const existing = { ...h.create("one"), cpus: 1, memoryBytes: GiB, ttlMs: 1000 };
          const candidate = { ...h.create("two"), cpus: 1, memoryBytes: GiB };
          const first = yield* Effect.result(h.run(existing));
          if (phase === "expired running") {
            expect(first).toMatchObject({ _tag: "Success" });
            yield* TestClock.adjust("2 seconds");
          } else {
            expect(first).toMatchObject({
              _tag: "Failure",
              failure: { context: { receipt: { workspace: { state: "partial", claim: { cpus: 1 } } } } },
            });
            h.running.delete(existing.workspaceId);
          }

          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const layer = layerAt(resolveLandoRoots({ userDataRoot: h.root }));
          const holding = yield* Effect.forkScoped(
            Effect.gen(function* () {
              const store = yield* StateStore;
              yield* store.withLock(
                `workspace-${existing.workspaceId}`,
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
                { mode: "exclusive", timeoutMs: 0 },
              );
            }).pipe(Effect.provide(layer)),
          );
          yield* Deferred.await(entered);
          stall = true;
          const heldFiles = yield* Effect.promise(() => snapshot(h.root));
          const held = yield* TestClock.withLive(
            h.target.quote({ origin: h.origin, intent: candidate }).pipe(Effect.timeout("2 seconds")),
          );
          expect(yield* Effect.promise(() => snapshot(h.root))).toEqual(heldFiles);
          expect(held.candidates).toMatchObject([
            { verdict: "refused", reason: "over-budget", reclaimable: { cpus: 0, memoryBytes: 0 } },
          ]);

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holding);
          stall = false;
          const releasedFiles = yield* Effect.promise(() => snapshot(h.root));
          const released = yield* h.target.quote({ origin: h.origin, intent: candidate });
          expect(yield* Effect.promise(() => snapshot(h.root))).toEqual(releasedFiles);
          expect(released.candidates).toMatchObject([
            { verdict: "fits-after-reconcile", reclaimable: { cpus: 1, memoryBytes: GiB } },
          ]);
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    ),
);

test("quote accounts for an out-of-band start without persisting the adopted claim", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.target.setBudget({ cpus: 2, memoryBytes: 4 * GiB });
        yield* h.run(h.create("one"));
        yield* h.run({
          method: "stop",
          scope: h.scope,
          machine: h.machine,
          workspaceId: "one",
          name: "one",
          generation: 1,
          requestId: "stop-one",
        });
        h.running.add("one");
        const candidate = h.create("two");
        const before = yield* Effect.promise(() => snapshot(h.root));
        const quote = yield* h.target.quote({ origin: h.origin, intent: candidate });
        expect(yield* Effect.promise(() => snapshot(h.root))).toEqual(before);
        expect(quote.candidates).toMatchObject([
          { verdict: "refused", reason: "over-budget", claimed: { cpus: 2, memoryBytes: 4 * GiB } },
        ]);
        expect(yield* Effect.result(h.run(candidate))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "over-budget" },
        });
      }),
    ),
  ));

test("quote can reclaim the claim of a crashed create observed stopped, without adding RAM to the sample", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture({
          availableMemoryBytes: 4 * GiB,
          after: ({ entry, workspace }) =>
            workspace.id === "one" && entry.step === "worktree"
              ? Effect.fail(
                  new StateStoreError({
                    reason: "io",
                    operation: "mutate",
                    remediation: "Resume the request.",
                  }),
                )
              : Effect.void,
        });
        yield* h.target.setBudget({ cpus: 2, memoryBytes: 8 * GiB });
        const first = h.create("one");
        expect(yield* Effect.result(h.run(first))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "StateStoreError" },
        });
        const candidate = h.create("two");
        const quoted = yield* h.target.quote({ origin: h.origin, intent: candidate });
        expect(quoted.candidates).toMatchObject([
          { verdict: "fits-after-reconcile", reclaimable: { cpus: 2, memoryBytes: 4 * GiB } },
        ]);
        const large = yield* h.target.quote({
          origin: h.origin,
          intent: { ...candidate, memoryBytes: 5 * GiB },
        });
        expect(large.candidates).toMatchObject([{ verdict: "refused" }]);
        expect((yield* h.run(candidate)).workspace?.state).toBe("running");
      }),
    ),
  ));

test("quote does not release a stop checkpoint's claim until sync drain is observed", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.target.setBudget({ cpus: 2, memoryBytes: 4 * GiB });
        yield* h.run(h.create("one"));
        let observation: WorkspaceObservation = { runtime: "running" };
        const lifecycle: WorkspaceLifecycleCapability = {
          perform: ({ entry }) =>
            Effect.gen(function* () {
              if (entry.step !== "stop")
                return yield* Effect.die(new Error("Only stop is wired in this fixture."));
              observation = { runtime: "stopped", drained: false };
              return { step: "stop" };
            }),
          evidence: () => Effect.die(new Error("Stop was already acknowledged.")),
          resolveMaintenanceStop: () => Effect.die(new Error("Stop was already acknowledged.")),
          observe: () => Effect.sync(() => observation),
          authorizeStart: () => Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
          guardRemoval: () => Effect.die(new Error("Removal is not wired in this fixture.")),
        };
        const target = yield* makeWorkspaceTarget({
          lifecycle,
          sampleHeadroom: Effect.succeed({ availableMemoryBytes: 4 * GiB }),
        }).pipe(Effect.provide(h.storeContext));
        const stop = {
          method: "stop",
          scope: h.scope,
          machine: h.machine,
          workspaceId: "one",
          name: "one",
          generation: 1,
          requestId: "stop-one",
        } as const;
        expect(
          yield* Effect.result(target.mutate({ origin: h.origin, intent: stop, digest: intentDigest(stop) })),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "outcome-unknown" } });
        const candidate = { origin: h.origin, intent: h.create("two") };
        expect((yield* target.quote(candidate)).candidates).toMatchObject([
          { verdict: "refused", reclaimable: { cpus: 0, memoryBytes: 0 } },
        ]);
        observation = { runtime: "unknown" };
        expect((yield* target.quote(candidate)).candidates).toMatchObject([
          { verdict: "refused", reclaimable: { cpus: 0, memoryBytes: 0 } },
        ]);
        observation = { runtime: "stopped", drained: true };
        expect((yield* target.quote(candidate)).candidates).toMatchObject([
          { verdict: "fits-after-reconcile", reclaimable: { cpus: 2, memoryBytes: 4 * GiB } },
        ]);
      }),
    ),
  ));
