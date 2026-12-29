import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

const claim = { cpus: 1, memoryBytes: 1024 ** 3 };

const lockRepository = Effect.fnUntraced(function* (h: Effect.Success<ReturnType<typeof fixture>>) {
  const acquired = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const writer = yield* Effect.forkScoped(
    Effect.gen(function* () {
      const store = yield* StateStore;
      return yield* store.withLock(
        `repo-${sha256Hex(h.repository.commonDir)}`,
        Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
        { mode: "exclusive", timeoutMs: 0 },
      );
    }).pipe(Effect.provide(h.storeContext)),
  );
  yield* Deferred.await(acquired);
  return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(writer)));
});

test("an explicit stop rechecks quiescence after the app restarts while the repository is locked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const observed = yield* Deferred.make<void>();
      let signal = false;
      let stops = 0;
      const h = yield* fixture({
        observe: () => {
          if (!signal) return undefined;
          signal = false;
          return Deferred.succeed(observed, undefined).pipe(Effect.as({ runtime: "stopped", drained: true }));
        },
        before: ({ entry }) =>
          Effect.sync(() => {
            if (entry.step === "stop") stops += 1;
          }),
      });
      const create = h.create("one");
      const { scope, machine, workspaceId, name } = create;
      const stop = { method: "stop", scope, machine, workspaceId, name } as const;
      yield* h.run(create);
      yield* h.run({ ...stop, generation: 1, requestId: "first-stop" });
      const releaseRepository = yield* lockRepository(h);
      signal = true;
      const current = yield* Effect.forkScoped(h.run({ ...stop, generation: 2, requestId: "current-stop" }));
      yield* Deferred.await(observed);
      h.running.add(workspaceId);
      yield* releaseRepository;

      expect(yield* Fiber.join(current)).toMatchObject({
        requestId: "current-stop",
        delivery: "settled",
        workspace: { state: "stopped", generation: 3 },
      });
      expect(h.running.has(workspaceId)).toBe(false);
      expect(stops).toBe(2);
    }).pipe(Effect.scoped),
  ));

test.each(["unchanged", "stale stop"] as const)(
  "a %s sibling observation does not exclusively lock the workspace or prove a write",
  (hint) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const observing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let pause = false;
        const h = yield* fixture({
          observe: ({ id }) => {
            if (id !== "one" || !pause) return undefined;
            pause = false;
            const snapshot: WorkspaceObservation =
              hint === "unchanged" ? { runtime: "running" } : { runtime: "stopped", drained: true };
            return Deferred.succeed(observing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(snapshot),
            );
          },
        });
        yield* h.target.setBudget(claim);
        yield* h.run({ ...h.create("one"), ...claim });
        if (hint === "stale stop") h.running.delete("one");
        pause = true;
        const admission = yield* Effect.forkScoped(Effect.result(h.run({ ...h.create("other"), ...claim })));
        yield* Deferred.await(observing);
        if (hint === "stale stop") h.running.add("one");

        const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };
        const use = yield* Effect.result(
          h.target.withUse({ ...selection, kind: "exec" }, () => Effect.succeed("used")),
        );
        yield* Deferred.succeed(release, undefined);

        expect(use).toMatchObject({ _tag: "Success", success: "used" });
        expect(yield* Fiber.join(admission)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "over-budget" },
        });
        expect((yield* h.target.status(selection)).workspace).toMatchObject({
          state: "running",
          generation: 1,
          claim,
        });
      }).pipe(Effect.scoped),
    ),
);

test("a real sibling expiry holds the exclusive workspace lock and claim through the stop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture({
        before: ({ workspace, entry }) =>
          workspace.id === "one" && entry.step === "stop"
            ? Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      yield* h.target.setBudget(claim);
      yield* h.run({ ...h.create("one"), ...claim, ttlMs: 1000 });
      yield* TestClock.adjust("1 second");
      const admission = yield* Effect.forkScoped(h.run({ ...h.create("other"), ...claim }));
      yield* Deferred.await(stopping);
      const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };

      expect(
        yield* Effect.result(h.target.withUse({ ...selection, kind: "exec" }, () => Effect.void)),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
      expect((yield* h.target.status(selection)).workspace).toMatchObject({
        state: "running",
        generation: 1,
        claim,
      });
      yield* Deferred.succeed(release, undefined);

      expect((yield* Fiber.join(admission)).workspace).toMatchObject({ state: "running" });
      expect((yield* h.target.status(selection)).workspace?.claim).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("a sweep skips runtime observations for siblings already in use", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let probes = 0;
      let inUse = false;
      const entered = yield* Deferred.make<void>();
      const h = yield* fixture({
        observe: ({ id }) =>
          id === "one" && inUse
            ? Effect.sync(() => {
                probes += 1;
                return { runtime: "running" };
              })
            : undefined,
      });
      yield* h.run({ ...h.create("one"), ...claim });
      const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };
      yield* Effect.forkScoped(
        h.target.withUse({ ...selection, kind: "exec" }, () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(entered);
      inUse = true;

      yield* h.run({ ...h.create("other"), ...claim });

      expect(probes).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("a slow sibling hint times out and is interrupted without blocking admission", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const observing = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let pause = false;
      const h = yield* fixture({
        observe: ({ id }) =>
          id === "one" && pause
            ? Deferred.succeed(observing, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(interrupted, undefined)),
              )
            : undefined,
      });
      yield* h.run({ ...h.create("one"), ...claim });
      pause = true;
      const admission = yield* Effect.forkScoped(h.run({ ...h.create("other"), ...claim }));
      yield* Deferred.await(observing);

      yield* TestClock.adjust("5 seconds");

      expect((yield* Fiber.join(admission)).warnings).toEqual(["reconcile-failed"]);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test.each(["untouched", "pending"] as const)(
  "%s sibling expiry does not wait for a repository writer or release the claim",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let stopped = 0;
        const h = yield* fixture({
          after: ({ workspace, entry }) =>
            Effect.gen(function* () {
              if (workspace.id !== "one" || entry.step !== "stop") return;
              stopped += 1;
              if (phase === "pending") {
                return yield* new StateStoreError({ reason: "io", operation: "stop", remediation: "Retry." });
              }
            }),
        });
        yield* h.target.setBudget(claim);
        yield* h.run({ ...h.create("one"), ...claim, ttlMs: 1000 });
        yield* TestClock.adjust("1 second");
        if (phase === "pending") {
          expect(yield* Effect.result(h.run({ ...h.create("seed"), ...claim }))).toMatchObject({
            _tag: "Failure",
            failure: { reason: "over-budget" },
          });
          expect(stopped).toBe(1);
        }
        const releaseRepository = yield* lockRepository(h);
        const candidate = { ...h.create("fits"), ...claim };
        const quote = () => h.target.quote({ origin: h.origin, intent: candidate });

        const blocked = yield* quote();

        const attempted = yield* TestClock.withLive(
          Effect.result(h.run({ ...h.create("blocked"), ...claim }).pipe(Effect.timeout("2 seconds"))),
        );
        expect(attempted).toMatchObject({
          _tag: "Failure",
          failure: { reason: "over-budget", context: { receipt: { warnings: ["reconcile-failed"] } } },
        });
        const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };
        expect((yield* h.target.status(selection)).workspace).toMatchObject({ generation: 1, claim });
        expect(stopped).toBe(phase === "pending" ? 1 : 0);

        yield* releaseRepository;
        expect(blocked.candidates).toMatchObject([
          { verdict: "refused", reason: "over-budget", reclaimable: { cpus: 0, memoryBytes: 0 } },
        ]);
        expect((yield* quote()).candidates).toMatchObject([
          phase === "pending"
            ? { verdict: "refused", reclaimable: { cpus: 0, memoryBytes: 0 } }
            : { verdict: "fits-after-reconcile", reclaimable: claim },
        ]);
        expect((yield* h.run(candidate)).workspace?.state).toBe("running");
        expect(stopped).toBe(1);
        expect((yield* h.target.status(selection)).workspace?.claim).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
