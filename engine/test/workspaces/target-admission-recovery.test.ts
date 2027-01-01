import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const crash = () => new StateStoreError({ reason: "io", operation: "mutate", remediation: "Check status." });

test.each(["local", "builder"] as const)(
  "a stopped pre-checkout workspace on %s refuses a fresh start without holding a claim",
  (alias) =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          before: ({ entry, workspace }) =>
            entry.step === "checkout" && workspace.id === "one" ? Effect.fail(crash()) : Effect.void,
        });
        const create = { ...h.create("one"), machine: { ...h.machine, alias } };
        const { workspaceId, name, scope, machine } = create;
        const base = { workspaceId, name, scope, machine };
        expect(yield* Effect.result(h.run(create))).toMatchObject({ failure: { _tag: "StateStoreError" } });
        yield* h.run({ ...base, method: "stop", generation: 1, requestId: "stop-one" });
        const start = { ...base, method: "start", generation: 2, requestId: "start-one" } as const;

        const refusal = yield* Effect.result(h.run(start));

        expect(refusal).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "invalid-state",
            context: { receipt: { workspace: { state: "stopped", generation: 2 } } },
          },
        });
        if (refusal._tag === "Failure") {
          if (alias === "local")
            expect(refusal.failure.remediation).toBe("Create another workspace with a different name.");
          else expect(refusal.failure.remediation).toMatch(/workspace:remove.*workspace:create/u);
        }
        expect(yield* Effect.result(h.run(start))).toEqual(refusal);
        const status = yield* h.target.status({ ...base, origin: h.origin });
        expect(status.workspace?.claim).toBeUndefined();
        expect(h.running.has(workspaceId)).toBe(false);
        if (alias === "local") {
          expect(yield* h.run(h.create("two"))).toMatchObject({
            delivery: "settled",
            workspace: { name: "two", state: "running" },
          });
        }
        expect(
          yield* h.run({ ...base, method: "remove", generation: 2, requestId: "remove-one" }),
        ).toMatchObject({
          delivery: "settled",
        });
      }),
    ),
);

test.each(["local", "builder"] as const)(
  "a partial workspace on %s with no checkout refuses a fresh start and claims nothing",
  (alias) =>
    check(
      Effect.gen(function* () {
        let checkoutBlocked = true;
        const h = yield* fixture({
          before: ({ entry }) =>
            entry.step === "checkout" && checkoutBlocked ? Effect.fail(crash()) : Effect.void,
        });
        const create = { ...h.create("one"), machine: { ...h.machine, alias } };
        const { workspaceId, name, scope, machine } = create;
        const base = { workspaceId, name, scope, machine };
        expect(yield* Effect.result(h.run(create))).toMatchObject({ failure: { _tag: "StateStoreError" } });
        const start = { ...base, method: "start", generation: 1, requestId: "start-one" } as const;

        const refusal = yield* Effect.result(h.run(start));

        expect(refusal).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "WorkspaceRequestError",
            reason: "invalid-state",
            context: { receipt: { workspace: { state: "partial", generation: 1 } } },
          },
        });
        if (refusal._tag === "Failure") {
          if (alias === "local") expect(refusal.failure.remediation).toContain("lando workspace:status one");
          else {
            expect(refusal.failure.remediation).toContain("workspace:remove --request");
            expect(refusal.failure.remediation).toContain("workspace:start");
            expect(refusal.failure.remediation).toContain("workspace:stop");
          }
        }
        expect(yield* Effect.result(h.run(start))).toEqual(refusal);
        const status = yield* h.target.status({ ...base, origin: h.origin, requestId: create.requestId });
        expect(status.workspace).toMatchObject({ state: "partial" });
        expect(status.workspace?.claim).toBeUndefined();
        expect(h.running.has(workspaceId)).toBe(false);
        expect(h.checkouts.has(workspaceId)).toBe(false);
        expect(status.next).toContainEqual(
          expect.objectContaining({
            kind: "resume",
            id: "apps:workspace:create",
            flags: { request: "create-one" },
          }),
        );
        checkoutBlocked = false;
        expect(yield* h.run(create)).toMatchObject({
          delivery: "settled",
          workspace: { name: "one", state: "running" },
        });
      }),
    ),
);

test("a fresh running start renews stored TTL, while replay never moves the expiry again", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const create = { ...h.create("one"), ttlMs: 10_000 };
      const { workspaceId, name, scope, machine } = create;
      yield* h.run(create);
      yield* TestClock.adjust("4 seconds");
      const start = {
        workspaceId,
        name,
        scope,
        machine,
        method: "start",
        generation: 1,
        requestId: "refresh-one",
      } as const;

      const refreshed = yield* h.run(start);

      expect(refreshed.workspace).toMatchObject({ expiresAt: "1970-01-01T00:00:14.000Z", generation: 2 });
      expect(refreshed.completed).toBeUndefined();
      yield* TestClock.adjust("7 seconds");
      expect(yield* h.run(start)).toEqual(refreshed);
      expect(yield* h.target.status({ workspaceId, scope, origin: h.origin })).toMatchObject({
        workspace: { state: "running", expired: false, generation: 2 },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test.each(["observed", "probe failed", "stale"] as const)(
  "fresh stop after an owner crashes between the sweep and lock acquisition: %s",
  (mode) =>
    check(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let handoff: Effect.Effect<void> | undefined;
        let heldAtStop: boolean | undefined;
        const h = yield* fixture({
          before: ({ entry, workspace }) => {
            if (workspace.id !== "one") return Effect.void;
            if (entry.step === "stop")
              return Effect.sync(() => {
                heldAtStop = workspace.held;
              });
            if (entry.step !== "activate") return Effect.void;
            return Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Effect.fail(crash())),
            );
          },
          observe: (workspace) => {
            if (workspace.id === "gate" && handoff) {
              return handoff.pipe(Effect.as({ runtime: "stopped", drained: true }));
            }
            if (workspace.id === "one" && workspace.state === "creating" && mode === "probe failed")
              return Effect.fail(crash());
          },
        });
        const gate = h.create("gate");
        yield* h.run(gate);
        const create = h.create("one");
        const owner = yield* Effect.forkScoped(Effect.result(h.run(create)));
        yield* Deferred.await(entered);
        // Move the gate to the end of the sweep, after the contended workspace.
        const { workspaceId, name, scope, machine } = gate;
        yield* h.run({
          workspaceId,
          name,
          scope,
          machine,
          method: "stop",
          generation: 1,
          requestId: "gate-stop",
        });
        handoff = Effect.gen(function* () {
          handoff = undefined;
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(owner)).toMatchObject({
            failure: { _tag: "StateStoreError", reason: "io" },
          });
        });
        const stop = {
          workspaceId: create.workspaceId,
          name: create.name,
          scope,
          machine,
          method: "stop",
          generation: mode === "stale" ? 0 : 1,
          requestId: "fresh-stop",
        } as const;

        const result = yield* Effect.result(h.run(stop));

        if (mode === "stale") {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "stale" } });
          expect(heldAtStop).toBeUndefined();
        } else {
          expect(result).toMatchObject({
            _tag: "Success",
            success: { workspace: { state: "stopped", generation: 2 }, completed: ["stop"] },
          });
          expect(heldAtStop).toBe(mode === "probe failed");
        }
      }),
    ),
);
