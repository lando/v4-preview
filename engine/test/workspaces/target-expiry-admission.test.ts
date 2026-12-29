import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const claim = { cpus: 1, memoryBytes: 1024 ** 3 };

const lockRepository = Effect.fnUntraced(function* (h: Effect.Success<ReturnType<typeof fixture>>) {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const writer = yield* Effect.forkScoped(
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* store.withLock(
        `repo-${sha256Hex(h.repository.commonDir)}`,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        { mode: "exclusive", timeoutMs: 0 },
      );
    }).pipe(Effect.provide(h.storeContext)),
  );
  yield* Deferred.await(entered);
  return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(writer)));
});

const signalRepositoryWait = Effect.fnUntraced(function* (
  h: Effect.Success<ReturnType<typeof fixture>>,
  waiting: Deferred.Deferred<void>,
) {
  const store = yield* StateStore.pipe(Effect.provide(h.storeContext));
  return {
    ...store,
    withLock: (key, body, options) =>
      key === `repo-${sha256Hex(h.repository.commonDir)}` && options?.mode === "shared"
        ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(store.withLock(key, body, options)))
        : store.withLock(key, body, options),
  } satisfies typeof store;
});

test.each(["repository", "approval", "unknown after approval", "headroom"] as const)(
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
                activation: { enforcement: "per-container", trust: "none-required", services: ["app"] },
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
        const store = yield* signalRepositoryWait(h, entered);
        const target = yield* makeWorkspaceTarget({
          lifecycle,
          sampleHeadroom: Effect.gen(function* () {
            samples += 1;
            if (delay === "headroom" && samples === 2) yield* pause;
            return { detectedCpus: 8, detectedMemoryBytes: 16 * 1024 ** 3 };
          }),
        }).pipe(
          Effect.provideService(
            StateStore,
            delay === "repository" ? store : yield* StateStore.pipe(Effect.provide(h.storeContext)),
          ),
        );
        const unlock = delay === "repository" ? yield* lockRepository(h) : Effect.void;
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
        yield* unlock;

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

test.each(["untouched", "confirmed"] as const)(
  "%s expiry does not settle from a stopped snapshot taken before the repository writer releases",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>();
        let draining = phase === "confirmed";
        let stops = 0;
        const h = yield* fixture({
          observe: ({ id }) => {
            if (id !== "one") return undefined;
            if (draining && stops === 1) return Effect.succeed({ runtime: "stopped", drained: false });
            return undefined;
          },
          before: ({ entry, workspace }) =>
            Effect.sync(() => {
              if (entry.step === "stop" && workspace.id === "one") stops += 1;
            }),
        });
        const { name, machine, scope, workspaceId } = h.create("one");
        yield* h.run({ ...h.create("one"), ...claim, ttlMs: 1000 });
        yield* TestClock.adjust("1 second");
        if (phase === "confirmed") yield* h.run({ ...h.create("confirm"), ...claim });
        draining = false;
        h.running.delete(workspaceId);
        const unlock = yield* lockRepository(h);
        const store = yield* signalRepositoryWait(h, waiting);
        const target = yield* makeWorkspaceTarget({
          lifecycle: {
            perform: ({ entry }) =>
              Effect.sync(() => {
                if (entry.step === "stop") {
                  stops += 1;
                  h.running.delete(workspaceId);
                  return { step: "stop" } as const;
                }
                h.running.add(workspaceId);
                return {
                  step: "activate",
                  activation: { enforcement: "per-container", trust: "none-required", services: ["app"] },
                } as const;
              }),
            evidence: () => Effect.die("No user step should be pending."),
            resolveMaintenanceStop: () => Effect.die("No maintenance should be pending."),
            observe: () =>
              Effect.sync(() =>
                h.running.has(workspaceId) ? { runtime: "running" } : { runtime: "stopped", drained: true },
              ),
            authorizeStart: () => Effect.void,
            authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
            guardRemoval: () => Effect.die("This command does not remove."),
          },
          sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 16 * 1024 ** 3 }),
        }).pipe(Effect.provideService(StateStore, store));
        const intent = {
          method: "start",
          generation: 1,
          requestId: "current",
          name,
          machine,
          scope,
          workspaceId,
        } as const;
        const start = yield* Effect.forkScoped(
          target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
        );
        yield* Deferred.await(waiting);
        h.running.add(workspaceId);
        yield* unlock;

        expect((yield* Fiber.join(start)).completed).toEqual(["activate"]);
        expect(stops).toBe(phase === "confirmed" ? 2 : 1);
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
          Effect.result(Fiber.join(admission).pipe(Effect.timeout("1 second"))),
        );
        expect(settled).toMatchObject({ _tag: "Success", success: { warnings: ["reconcile-failed"] } });
        stall = false;
        expect(
          (yield* h.target.status({ origin: h.origin, scope: h.scope, workspaceId: "one" })).workspace?.claim,
        ).toMatchObject(claim);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
