import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const claim = { cpus: 1, memoryBytes: 1024 ** 3 };

test.each(["approval", "unknown after approval", "headroom"] as const)(
  "a start crossing the expiry deadline at %s never refreshes the old run",
  (delay) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const h = yield* fixture();
        const create = h.create("one");
        const { name, machine, scope, workspaceId } = create;
        yield* h.run({ ...create, ...claim, ttlMs: 1000 });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const pause = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
        const calls: string[] = [];
        let unknown = false;
        let samples = 0;
        const lifecycle: WorkspaceLifecycleCapability = {
          perform: ({ entry }) =>
            Effect.sync(() => {
              calls.push(entry.step);
              if (entry.step === "stop") {
                h.running.delete(workspaceId);
                return { step: "stop" } as const;
              }
              h.running.add(workspaceId);
              return {
                step: "activate",
                activation: {
                  trust: "none-required",
                  services: ["app"],
                  limits: { provider: "test", applied: true },
                },
              } as const;
            }),
          evidence: () => Effect.die("No user step should be pending."),
          resolveMaintenanceStop: () => Effect.die("No maintenance should be pending."),
          observe: () =>
            Effect.sync(() => {
              if (unknown) return { runtime: "unknown" } as const;
              return h.running.has(workspaceId)
                ? ({ runtime: "running" } as const)
                : ({ runtime: "stopped", drained: true } as const);
            }),
          authorizeStart: () =>
            delay === "approval" || delay === "unknown after approval" ? pause : Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
          guardRemoval: () => Effect.die("This command does not remove."),
        };
        const target = yield* makeWorkspaceTarget({
          lifecycle,
          sampleHeadroom: Effect.gen(function* () {
            samples += 1;
            if (delay === "headroom" && samples === 2) yield* pause;
            return { detectedCpus: 8, detectedMemoryBytes: 16 * 1024 ** 3 };
          }),
        }).pipe(Effect.provide(h.storeContext));
        const intent = {
          method: "start",
          generation: 1,
          requestId: "current",
          name,
          machine,
          scope,
          workspaceId,
        } as const;
        const operation = yield* Effect.forkScoped(
          Effect.result(target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) })),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust("1 second");
        unknown = delay === "unknown after approval";
        yield* Deferred.succeed(release, undefined);

        const result = yield* Fiber.join(operation);

        if (unknown) {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
          expect(calls).toEqual([]);
          expect((yield* target.status({ workspaceId, origin: h.origin, scope })).workspace).toMatchObject({
            state: "running",
            generation: 1,
            expired: true,
            claim,
          });
        } else {
          expect(result).toMatchObject({
            _tag: "Success",
            success: { completed: ["activate"], workspace: { state: "running", generation: 2 } },
          });
          expect(calls).toEqual(["stop", "activate"]);
        }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test.each(["expired", "in-flight"] as const)(
  "a hung %s sibling observation cannot stall another admission",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const seen = yield* Deferred.make<void>();
        let stall = false;
        const h = yield* fixture({
          observe: ({ id }) =>
            id === "one" && stall
              ? Deferred.succeed(seen, undefined).pipe(Effect.andThen(Effect.never))
              : undefined,
          before: ({ workspace, entry }) =>
            phase === "in-flight" && workspace.id === "one" && entry.step === "activate"
              ? Effect.fail(
                  new StateStoreError({ reason: "io", operation: "activate", remediation: "Retry." }),
                )
              : Effect.void,
        });
        const first = { ...h.create("one"), ...claim, ttlMs: 1000 };
        yield* h.target.setBudget({ cpus: 2, memoryBytes: 2 * claim.memoryBytes });
        yield* Effect.result(h.run(first));
        yield* TestClock.adjust("1 second");
        stall = true;
        const admission = yield* Effect.forkScoped(h.run({ ...h.create("other"), ...claim }));
        yield* Deferred.await(seen);
        yield* TestClock.adjust("5 seconds");

        const settled = yield* TestClock.withLive(
          Effect.result(Fiber.join(admission).pipe(Effect.timeout("10 seconds"))),
        );
        expect(settled).toMatchObject({ _tag: "Success", success: { warnings: ["reconcile-failed"] } });
        stall = false;
        expect(
          (yield* h.target.status({ origin: h.origin, scope: h.scope, workspaceId: "one" })).workspace?.claim,
        ).toMatchObject(claim);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
