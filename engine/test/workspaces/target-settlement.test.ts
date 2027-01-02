import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import type {
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "../../src/workspaces/capabilities.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const ackLost = () =>
  new StateStoreError({ reason: "io", operation: "mutate", remediation: "Resume the request." });

test.each(["normal", "recovered"] as const)(
  "a %s activation that is no longer running settles start-failed and releases its claim",
  (mode) =>
    check(
      Effect.gen(function* () {
        let afterActivation: () => void = () => undefined;
        let activations = 0;
        const h = yield* fixture({
          after: ({ entry }) =>
            entry.step !== "activate"
              ? Effect.void
              : Effect.gen(function* () {
                  activations += 1;
                  afterActivation();
                  if (mode === "recovered") return yield* ackLost();
                }),
        });
        const intent = h.create("one");
        if (mode === "recovered") {
          expect(yield* Effect.result(h.run(intent))).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError" },
          });
          h.running.delete("one");
        } else {
          afterActivation = () => {
            h.running.delete("one");
          };
        }
        const result = yield* Effect.result(h.run(intent));
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "WorkspaceNotStartedError",
            reason: "start-failed",
            context: { receipt: { delivery: "settled", workspace: { state: "stopped", generation: 1 } } },
          },
        });
        const status = yield* h.target.status({
          origin: h.origin,
          scope: h.scope,
          workspaceId: "one",
          requestId: intent.requestId,
        });
        expect(status.workspace?.claim).toBeUndefined();
        expect(yield* Effect.result(h.run(intent))).toEqual(result);
        expect(activations).toBe(1);
      }),
    ),
);

test.each(["unknown", "timed out"] as const)(
  "a start with %s observation stays unfinished until running is observed without another activation",
  (mode) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.run(h.create("one"));
        const base = { workspaceId: "one", name: "one", machine: h.machine, scope: h.scope };
        yield* h.run({ ...base, method: "stop", requestId: "initial-stop", generation: 1 });
        let observed: WorkspaceObservation = { runtime: "stopped", drained: true };
        const waiting = yield* Deferred.make<void>();
        let activations = 0;
        const lifecycle: WorkspaceLifecycleCapability = {
          perform: ({ entry }) =>
            Effect.gen(function* () {
              if (entry.step !== "activate")
                return yield* Effect.die(new Error("Only activation is wired in this fixture."));
              activations += 1;
              observed = { runtime: "unknown" };
              return {
                step: "activate",
                activation: {
                  trust: "none-required",
                  services: ["app"],
                  limits: { provider: "test", applied: true },
                },
              } as const;
            }),
          evidence: () =>
            Effect.die(new Error("Activation was acknowledged, so no evidence lookup is needed.")),
          resolveMaintenanceStop: () =>
            Effect.die(new Error("Maintenance stop is not part of this fixture.")),
          observe: () =>
            Effect.suspend(() =>
              mode === "timed out" && observed.runtime === "unknown"
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeed(observed),
            ),
          authorizeStart: () => Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
          guardRemoval: () => Effect.die(new Error("Removal is not wired in this fixture.")),
        };
        const target = yield* makeWorkspaceTarget({
          lifecycle,
          sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
        }).pipe(Effect.provide(h.storeContext));
        const intent = { ...base, method: "start", requestId: "start-one", generation: 2 } as const;
        const dispatch = target.mutate({ intent, digest: intentDigest(intent), origin: h.origin });
        const attempt = yield* Effect.forkScoped(Effect.result(dispatch));
        if (mode === "timed out") {
          yield* Deferred.await(waiting);
          yield* TestClock.adjust("30 seconds");
        }
        expect(yield* Fiber.join(attempt)).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "outcome-unknown",
            context: {
              receipt: {
                delivery: "unfinished",
                completed: ["activate"],
                workspace: { state: "partial", claim: { cpus: 2 } },
              },
            },
          },
        });
        observed = { runtime: "running" };
        expect(yield* dispatch).toMatchObject({
          delivery: "settled",
          workspace: { state: "running", generation: 3 },
        });
        expect(activations).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
);

test.each([true, false])(
  "a fresh start after an undrained out-of-band stop reacquires capacity (fits: %s)",
  (fits) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({ stoppedDrained: false });
        const create = h.create("one");
        const { workspaceId, name, machine, scope } = create;
        yield* h.run({ ...create, cpus: 2 });
        yield* h.target.setBudget({ cpus: fits ? 2 : 1, memoryBytes: 32 * 1024 ** 3 });
        h.running.delete(workspaceId);
        const intent: WorkspaceIntent = {
          method: "start",
          requestId: "restart-one",
          generation: 1,
          name,
          workspaceId,
          machine,
          scope,
        };
        const result = yield* Effect.result(h.run(intent));
        if (fits) {
          expect(result).toMatchObject({ _tag: "Success", success: { delivery: "settled" } });
          expect(h.running.has(workspaceId)).toBe(true);
        } else {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "over-budget" } });
          const status = yield* h.target.status({ workspaceId, scope, origin: h.origin });
          expect(status.workspace?.state).toBe("stopped");
          expect(status.workspace?.claim).toBeUndefined();
        }
      }),
    ),
);

test.each(["unobserved", "undrained"] as const)(
  "an %s stop retains its held claim and completes only after observing a drained stop",
  (mode) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture();
        yield* h.run(h.create("one"));
        let status: WorkspaceObservation = { runtime: "running" };
        let dispatched = 0;
        const lifecycle: WorkspaceLifecycleCapability = {
          perform: ({ entry }) =>
            Effect.gen(function* () {
              if (entry.step !== "stop")
                return yield* Effect.die(new Error("Only stop is wired in this fixture."));
              dispatched += 1;
              status =
                mode === "unobserved" ? { runtime: "unknown" } : { runtime: "stopped", drained: false };
              if (mode === "undrained") return yield* ackLost();
              return { step: "stop" };
            }),
          evidence: () => Effect.succeed({ outcome: "complete", completed: { step: "stop" } }),
          resolveMaintenanceStop: () =>
            Effect.die(new Error("Maintenance stop is not part of this fixture.")),
          observe: () => Effect.sync(() => status),
          authorizeStart: () => Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
          guardRemoval: () => Effect.die(new Error("Removal is not wired in this fixture.")),
        };
        const target = yield* makeWorkspaceTarget({ lifecycle }).pipe(Effect.provide(h.storeContext));
        const intent: WorkspaceIntent = {
          method: "stop",
          requestId: "stop-one",
          workspaceId: "one",
          name: "one",
          generation: 1,
          machine: h.machine,
          scope: h.scope,
        };
        const dispatch = target.mutate({ intent, digest: intentDigest(intent), origin: h.origin });
        if (mode === "undrained") {
          expect(yield* Effect.result(dispatch)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "StateStoreError" },
          });
        }
        expect(yield* Effect.result(dispatch)).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "outcome-unknown",
            context: {
              receipt: {
                delivery: "unfinished",
                completed: ["stop"],
                workspace: { state: "partial", claim: { cpus: 2 } },
              },
            },
          },
        });
        status = { runtime: "stopped", drained: true };
        const finished = yield* dispatch;
        expect(finished).toMatchObject({
          delivery: "settled",
          workspace: { state: "stopped", generation: 2 },
        });
        expect(finished.workspace?.claim).toBeUndefined();
        expect(dispatched).toBe(1);
      }),
    ),
);
