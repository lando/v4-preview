import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { type StateBucket, type StateBucketSpec, StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const GiB = 1024 ** 3;

const lifecycleFor = (running: Set<string>): WorkspaceLifecycleCapability => {
  const unexpected = Effect.die(new Error("Unexpected workspace operation."));
  return {
    observe: ({ id }) =>
      Effect.sync(() => (running.has(id) ? { runtime: "running" } : { runtime: "stopped", drained: true })),
    perform: ({ workspace, entry }) =>
      Effect.gen(function* () {
        if (entry.step !== "activate") return yield* unexpected;
        running.add(workspace.id);
        return {
          step: "activate",
          activation: {
            trust: "none-required",
            services: ["app"],
            limits: { provider: "test", applied: true },
          },
        };
      }),
    authorizeStart: () => Effect.void,
    authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
    evidence: () => unexpected,
    resolveMaintenanceStop: () => unexpected,
    guardRemoval: () => unexpected,
  };
};

test("refuses a start when another activation settles between the available-RAM sample and admission", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const activating = yield* Deferred.make<void>();
        const finishActivation = yield* Deferred.make<void>();
        const enteringAdmission = yield* Deferred.make<void>();
        const allowAdmission = yield* Deferred.make<void>();
        let availableMemoryBytes = GiB;
        const h = yield* fixture({
          before: ({ entry, workspace }) =>
            entry.step === "activate" && workspace.id === "one"
              ? Deferred.succeed(activating, undefined).pipe(
                  Effect.andThen(Deferred.await(finishActivation)),
                  Effect.tap(() => Effect.sync(() => (availableMemoryBytes = 0))),
                )
              : Effect.void,
        });
        yield* h.target.setBudget({ cpus: 4, memoryBytes: 8 * GiB });
        yield* h.run({ ...h.create("two"), cpus: 1, memoryBytes: GiB });
        const start = {
          scope: h.scope,
          machine: h.machine,
          workspaceId: "two",
          name: "two",
          method: "start",
          requestId: "start-two",
          generation: 2,
        } as const;
        yield* h.run({ ...start, method: "stop", requestId: "stop-two", generation: 1 });
        const first = yield* Effect.forkScoped(h.run({ ...h.create("one"), cpus: 1, memoryBytes: GiB }));
        yield* Deferred.await(activating);

        let afterPreflight = false;
        let gateAdmission = true;
        const target = yield* Effect.gen(function* () {
          const store = yield* StateStore;
          return yield* makeWorkspaceTarget({
            lifecycle: lifecycleFor(h.running),
            sampleHeadroom: Effect.sync(() => {
              if (afterPreflight) return { availableMemoryBytes };
              afterPreflight = true;
              return { availableMemoryBytes: 2 * GiB };
            }),
          }).pipe(
            Effect.provideService(StateStore, {
              ...store,
              open: <A, I>(spec: StateBucketSpec<A, I>) =>
                store.open<A, I>(spec).pipe(
                  Effect.map(
                    (bucket): StateBucket<A> => ({
                      ...bucket,
                      mutate: (f) =>
                        Effect.gen(function* () {
                          if (afterPreflight && gateAdmission) {
                            gateAdmission = false;
                            // Pause before the real bucket lock so the first activation can settle.
                            yield* Deferred.succeed(enteringAdmission, undefined);
                            yield* Deferred.await(allowAdmission);
                          }
                          return yield* bucket.mutate(f);
                        }),
                    }),
                  ),
                ),
            }),
          );
        }).pipe(Effect.provide(h.storeContext));
        const second = yield* Effect.forkScoped(
          Effect.result(target.mutate({ origin: h.origin, intent: start, digest: intentDigest(start) })),
        );

        yield* Deferred.await(enteringAdmission);
        yield* Deferred.succeed(finishActivation, undefined);
        expect((yield* Fiber.join(first)).workspace?.state).toBe("running");
        yield* Deferred.succeed(allowAdmission, undefined);
        expect(yield* Fiber.join(second)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "host-pressure" },
        });
      }),
    ),
  ));

test("quote adds expired running RAM after flooring headroom depleted by pending claims", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const activating = yield* Deferred.make<void>();
        const finishActivation = yield* Deferred.make<void>();
        const h = yield* fixture({
          before: ({ entry, workspace }) =>
            entry.step === "activate" && workspace.id === "pending"
              ? Deferred.succeed(activating, undefined).pipe(Effect.andThen(Deferred.await(finishActivation)))
              : Effect.void,
        });
        yield* h.target.setBudget({ cpus: 4, memoryBytes: 8 * GiB });
        yield* h.run({ ...h.create("expired"), cpus: 1, memoryBytes: 2 * GiB, ttlMs: 1000 });
        const pending = yield* Effect.forkScoped(
          h.run({ ...h.create("pending"), cpus: 1, memoryBytes: 2 * GiB }),
        );
        yield* Deferred.await(activating);
        yield* TestClock.adjust("2 seconds");
        const target = yield* makeWorkspaceTarget({
          lifecycle: lifecycleFor(h.running),
          sampleHeadroom: Effect.succeed({ availableMemoryBytes: GiB }),
        }).pipe(Effect.provide(h.storeContext));

        const quote = yield* target.quote({
          origin: h.origin,
          intent: { ...h.create("candidate"), cpus: 1, memoryBytes: 2 * GiB },
        });
        yield* Deferred.succeed(finishActivation, undefined);
        yield* Fiber.join(pending);
        expect(quote.candidates).toMatchObject([
          {
            verdict: "fits-after-reconcile",
            reason: "host-pressure",
            reclaimable: { memoryBytes: 2 * GiB },
            headroom: { effectiveAvailableMemoryBytes: 0 },
          },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ));

test.each(["running", "unknown", "typed failure"] as const)(
  "quote matches admission for a crashed stop with %s observation without changing the ledger",
  (observation) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stopping = yield* Deferred.make<void>();
          const crash = yield* Deferred.make<void>();
          const h = yield* fixture({
            availableMemoryBytes: 4 * GiB,
            observe: ({ state }) => {
              if (observation === "running" || (state !== "stopping" && state !== "partial"))
                return undefined;
              return observation === "unknown"
                ? Effect.succeed({ runtime: "unknown" })
                : Effect.fail(
                    new StateStoreError({ reason: "io", operation: "observe", remediation: "Retry." }),
                  );
            },
            before: ({ entry }) =>
              entry.step === "stop"
                ? Deferred.succeed(stopping, undefined).pipe(
                    Effect.andThen(Deferred.await(crash)),
                    Effect.andThen(
                      Effect.fail(
                        new StateStoreError({
                          reason: "io",
                          operation: "mutate",
                          remediation: "Resume the request.",
                        }),
                      ),
                    ),
                  )
                : Effect.void,
          });
          yield* h.target.setBudget({ cpus: 4, memoryBytes: 8 * GiB });
          yield* h.run(h.create("existing"));
          const stopIntent = {
            scope: h.scope,
            machine: h.machine,
            workspaceId: "existing",
            name: "existing",
            method: "stop",
            requestId: "stop-existing",
            generation: 1,
          } as const;
          const stop = yield* Effect.forkScoped(Effect.result(h.run(stopIntent)));
          yield* Deferred.await(stopping);
          const intent = h.create("candidate");
          const quote = h.target.quote({ origin: h.origin, intent });
          expect((yield* quote).candidates).toMatchObject([{ verdict: "fits" }]);
          yield* Deferred.succeed(crash, undefined);
          expect(yield* Fiber.join(stop)).toMatchObject({ failure: { _tag: "StateStoreError" } });

          const path = join(h.root, "workspaces", "target.json");
          const snapshot = Effect.promise(async () => {
            const { ino, mtimeMs, ctimeMs } = await stat(path);
            return { ino, mtimeMs, ctimeMs, contents: await readFile(path, "utf8") };
          });
          const before = yield* snapshot;
          const afterCrash = yield* quote;
          expect(yield* snapshot).toEqual(before);
          expect(afterCrash.candidates).toMatchObject([
            {
              verdict: "refused",
              reason: "host-pressure",
              reclaimable: { memoryBytes: 0 },
              headroom: { effectiveAvailableMemoryBytes: 0 },
            },
          ]);
          const refusal = yield* Effect.flip(h.run(intent));
          expect(refusal).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "host-pressure" });
          if (refusal._tag !== "WorkspaceAdmissionError") return yield* refusal;
          expect(refusal.context?.receipt.warnings).toEqual(
            observation === "typed failure" ? ["reconcile-failed"] : undefined,
          );
          expect(yield* h.target.status({ ...stopIntent, origin: h.origin })).toMatchObject({
            workspace: { state: "partial", claim: { memoryBytes: 4 * GiB } },
            pending: { requestId: "stop-existing", delivery: "unfinished" },
          });
        }),
      ),
    ),
);
