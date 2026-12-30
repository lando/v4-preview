import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

const claim = { cpus: 1, memoryBytes: 1024 ** 3 };

test("a start can settle after an observation takes 29 seconds", () =>
  Effect.gen(function* () {
    const observing = yield* Deferred.make<void>();
    const h = yield* fixture({
      observe: ({ state }) =>
        state === "starting"
          ? Deferred.succeed(observing, undefined).pipe(
              Effect.andThen(Effect.sleep("29 seconds")),
              Effect.as({ runtime: "running" }),
            )
          : undefined,
    });
    const create = h.create("one");
    const { scope, machine, workspaceId, name } = create;
    const intent = { scope, machine, workspaceId, name };
    yield* h.run(create);
    yield* h.run({ ...intent, method: "stop", requestId: "stop-one", generation: 1 });
    const result = yield* Effect.forkScoped(
      Effect.result(h.run({ ...intent, method: "start", requestId: "start-one", generation: 2 })),
    );
    yield* Deferred.await(observing);
    yield* TestClock.adjust("29 seconds");

    expect(yield* Fiber.join(result)).toMatchObject({
      _tag: "Success",
      success: { delivery: "settled", workspace: { state: "running" } },
    });
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise));

test("a repeated stop can settle after a final observation takes 6 seconds", () =>
  Effect.gen(function* () {
    const observing = yield* Deferred.make<void>();
    let second = false;
    let delayed = false;
    const h = yield* fixture({
      observe: ({ state }) => {
        if (!second || delayed || state !== "stopping") return undefined;
        delayed = true;
        return Deferred.succeed(observing, undefined).pipe(
          Effect.andThen(Effect.sleep("6 seconds")),
          Effect.as({ runtime: "stopped", drained: true }),
        );
      },
    });
    const create = h.create("one");
    const { scope, machine, workspaceId, name } = create;
    const stop = { method: "stop", scope, machine, workspaceId, name } as const;
    yield* h.run(create);
    yield* h.run({ ...stop, requestId: "first-stop", generation: 1 });
    second = true;
    const result = yield* Effect.forkScoped(
      Effect.result(h.run({ ...stop, requestId: "second-stop", generation: 2 })),
    );
    yield* Deferred.await(observing);
    yield* TestClock.adjust("6 seconds");

    expect(yield* Fiber.join(result)).toMatchObject({
      _tag: "Success",
      success: { delivery: "settled", workspace: { state: "stopped" } },
    });
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise));

test.each([
  ["exited by itself", false],
  ["is already stopped", true],
])("an explicit stop runs the owner stop when the app %s", (_state, repeated) =>
  Effect.gen(function* () {
    let stops = 0;
    const h = yield* fixture({
      before: ({ entry }) =>
        Effect.sync(() => {
          if (entry.step === "stop") stops += 1;
        }),
    });
    const create = h.create("one");
    const { scope, machine, workspaceId, name } = create;
    const stop = { method: "stop", scope, machine, workspaceId, name } as const;
    yield* h.run(create);
    if (repeated) yield* h.run({ ...stop, requestId: "first-stop", generation: 1 });
    else {
      h.running.delete(workspaceId);
      // Another workspace's visit records the exit before anyone asks for a stop.
      yield* h.run(h.create("two"));
    }
    stops = 0;

    const current = { ...stop, requestId: "current-stop", generation: repeated ? 2 : 1 };
    expect(yield* h.run(current)).toMatchObject({ delivery: "settled", workspace: { state: "stopped" } });
    expect(stops).toBe(1);
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("an explicit stop checks again when the app restarts after its first observation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let restart = false;
      let stops = 0;
      const h = yield* fixture({
        observe: ({ id }) => {
          if (!restart) return undefined;
          restart = false;
          return Effect.sync(() => {
            h.running.add(id);
            return { runtime: "stopped", drained: true };
          });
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
      restart = true;

      expect(yield* h.run({ ...stop, generation: 2, requestId: "current-stop" })).toMatchObject({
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
  "an admission reclaims an expired sibling whose stop is %s, and stops it once",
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
            failure: { reason: "over-budget", context: { receipt: { warnings: ["reconcile-failed"] } } },
          });
        }
        const candidate = { ...h.create("fits"), ...claim };
        expect((yield* h.target.quote({ origin: h.origin, intent: candidate })).candidates).toMatchObject([
          phase === "pending"
            ? { verdict: "refused", reason: "over-budget", reclaimable: { cpus: 0, memoryBytes: 0 } }
            : { verdict: "fits-after-reconcile", reclaimable: claim },
        ]);

        expect((yield* h.run(candidate)).workspace?.state).toBe("running");

        expect(stopped).toBe(1);
        const selection = { origin: h.origin, scope: h.scope, workspaceId: "one" };
        expect((yield* h.target.status(selection)).workspace?.claim).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
