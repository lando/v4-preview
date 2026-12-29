import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each(["inconclusive", "failed", "lost after reconcile", "stopped after reconcile"] as const)(
  "start requires running proof at admission: %s",
  (mode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observing = false;
        let afterReconcile: (() => void) | undefined;
        const steps: string[] = [];
        const h = yield* fixture({
          observe: () => {
            if (!observing) return undefined;
            const externalStop = afterReconcile;
            if (externalStop !== undefined) {
              return Effect.sync(() => {
                afterReconcile = undefined;
                externalStop();
                return { runtime: "running" } as const;
              });
            }
            if (mode === "stopped after reconcile") return undefined;
            return mode === "failed"
              ? Effect.fail(
                  new StateStoreError({ operation: "observe", reason: "io", remediation: "Retry." }),
                )
              : Effect.succeed({ runtime: "unknown" });
          },
          before: ({ entry }) =>
            Effect.sync(() => {
              if (observing) steps.push(entry.step);
            }),
        });
        const create = { ...h.create("one"), ttlMs: 10_000 };
        const { workspaceId, name, scope, machine } = create;
        yield* h.run(create);
        yield* TestClock.adjust("4 seconds");
        if (mode === "lost after reconcile" || mode === "stopped after reconcile") {
          afterReconcile = () => h.running.delete(workspaceId);
        } else {
          h.running.delete(workspaceId);
        }
        observing = true;
        const start = {
          workspaceId,
          name,
          scope,
          machine,
          method: "start",
          generation: 1,
          requestId: "refresh-one",
          ttlMs: 20_000,
        } as const;

        const result = yield* Effect.result(h.run(start));

        const restarted = {
          completed: ["activate"],
          workspace: { state: "running", generation: 2, expiresAt: "1970-01-01T00:00:24.000Z" },
        };
        if (mode === "stopped after reconcile") {
          expect(result).toMatchObject({ _tag: "Success", success: restarted });
          expect(steps).toEqual(["activate"]);
          expect(h.running.has(workspaceId)).toBe(true);
          return;
        }
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "busy",
            context: { receipt: { delivery: "unknown", warnings: ["reconcile-failed"] } },
          },
        });
        expect(h.running.has(workspaceId)).toBe(false);
        expect(steps).toEqual([]);
        const status = yield* h.target.status({
          workspaceId,
          scope,
          origin: h.origin,
          requestId: start.requestId,
          method: "start",
        });
        expect(status).toMatchObject({
          workspace: { state: "running", fresh: false, generation: 1, expiresAt: "1970-01-01T00:00:10.000Z" },
          pending: { delivery: "unknown" },
        });
        observing = false;
        expect(yield* h.run(start)).toMatchObject(restarted);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test.each(["initial", "after approval"] as const)("a stalled %s start observation is isolated", (phase) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const h = yield* fixture();
      const { workspaceId, name, scope, machine } = h.create("one");
      yield* h.run(h.create("one"));
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let approved = false;
      const unexpected = () => Effect.die("A running refresh performs no lifecycle steps.");
      const target = yield* makeWorkspaceTarget({
        lifecycle: {
          perform: unexpected,
          evidence: unexpected,
          resolveMaintenanceStop: unexpected,
          guardRemoval: unexpected,
          authorizeUse: unexpected,
          authorizeStart: () =>
            Effect.sync(() => {
              approved = true;
            }),
          observe: () =>
            Effect.gen(function* () {
              if (phase === "initial" && !approved) {
                yield* Deferred.succeed(entered, undefined);
                yield* Effect.never;
              }
              if (phase === "after approval" && approved) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return { runtime: "running" } as const;
            }),
        },
        sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
      }).pipe(Effect.provide(h.storeContext));
      const intent = {
        workspaceId,
        name,
        scope,
        machine,
        generation: 1,
        method: "start",
        requestId: "refresh",
      } as const;
      const start = yield* Effect.forkScoped(
        target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
      );
      yield* Deferred.await(entered);
      if (phase === "initial") {
        yield* TestClock.adjust("5 seconds");
      } else {
        const published = yield* TestClock.withLive(
          h.target
            .publishOffer({
              label: "unrelated",
              generation: "first",
              repository: h.repository,
              maxWorkspaces: 2,
              maxTransferBytes: 32 * 1024 ** 2,
              requireWorkspaceTrust: false,
              allow: [],
            })
            .pipe(Effect.timeout("1 second"), Effect.result),
        );
        expect(published).toMatchObject({ _tag: "Success", success: { state: "active" } });
        yield* Deferred.succeed(release, undefined);
      }
      const refreshed = yield* TestClock.withLive(
        Fiber.join(start).pipe(Effect.timeout("1 second"), Effect.result),
      );
      expect(refreshed).toMatchObject({
        _tag: "Success",
        success: { delivery: "settled", workspace: { state: "running", generation: 2 } },
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ),
);
