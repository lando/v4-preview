import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { type AppLifecycle, makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { type AppOperations, appOperations } from "../../src/app/operations.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("handle-scope-interrupt"),
  name: "handle-scope-interrupt",
  slug: "handle-scope-interrupt",
  root: AbsolutePath.make("/handle-scope-interrupt"),
  services: {},
});

/**
 * Wraps a real lifecycle so the first staged fork pauses at a gate after the
 * fork, letting a test land an interrupt between fork and record/discard.
 * Every staged scope records its close through a finalizer.
 */
const gatedLifecycle = Effect.fnUntraced(function* (handleScope: Scope.Scope, secondForkFailure?: Error) {
  const real = yield* makeAppLifecycle(handleScope);
  const firstForked = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const staged: Array<Scope.Closeable> = [];
  const closed: Array<Scope.Closeable> = [];
  let forks = 0;
  const lifecycle: AppLifecycle = {
    ...real,
    stageFresh: Effect.gen(function* () {
      forks++;
      if (forks === 2 && secondForkFailure !== undefined) return yield* Effect.die(secondForkFailure);
      const scope = yield* real.stageFresh;
      staged.push(scope);
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          closed.push(scope);
        }),
      );
      if (forks === 1) {
        yield* Deferred.succeed(firstForked, undefined);
        yield* Deferred.await(release);
      }
      return scope;
    }),
  };
  return { lifecycle, firstForked, release, staged, closed };
});

const handleWith = (lifecycle: AppLifecycle, ops: AppOperations) =>
  makeAppHandle(
    { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
    Context.makeUnsafe<AppHandleRuntimeServices>(new Map()),
    ops,
    lifecycle,
  );

/** Interrupts `fiber` while it is parked at the gate, then releases the gate. */
const interruptAtGate = Effect.fnUntraced(function* (
  fiber: Fiber.Fiber<unknown, unknown>,
  firstForked: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
) {
  yield* Deferred.await(firstForked);
  fiber.interruptUnsafe();
  yield* Deferred.succeed(release, undefined);
  yield* Fiber.await(fiber);
});

test("an interrupt between the two forks of a restart discards every staged scope", async () => {
  const ops: AppOperations = {
    ...appOperations,
    restartApp: () => Effect.never,
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { lifecycle, firstForked, release, staged, closed } = yield* gatedLifecycle(
          yield* Effect.scope,
        );
        const handle = handleWith(lifecycle, ops);
        const fiber = yield* Effect.forkChild(handle.restart());
        yield* interruptAtGate(fiber, firstForked, release);
        expect(new Set(closed)).toEqual(new Set(staged));
        expect(yield* lifecycle.current).toBeUndefined();
      }),
    ),
  );
});

test("a defect in the second restart fork discards the first scope before the handle closes", async () => {
  const failure = new Error("second fork failed");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { lifecycle, release, staged, closed } = yield* gatedLifecycle(yield* Effect.scope, failure);
        const handle = handleWith(lifecycle, { ...appOperations, restartApp: () => Effect.never });
        yield* Deferred.succeed(release, undefined);

        const exit = yield* Effect.exit(handle.restart());
        if (!Exit.isFailure(exit)) throw new Error("Expected the second fork to fail");
        expect(Cause.squash(exit.cause)).toBe(failure);
        expect(staged).toHaveLength(1);
        expect(closed).toEqual(staged);
      }),
    ),
  );
});

test("an interrupt between fork and record in a selected rebuild records the staged scope", async () => {
  const ops: AppOperations = {
    ...appOperations,
    rebuildApp: () => Effect.never,
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { lifecycle, firstForked, release, staged, closed } = yield* gatedLifecycle(
          yield* Effect.scope,
        );
        const handle = handleWith(lifecycle, ops);
        const fiber = yield* Effect.forkChild(handle.rebuild({ services: [ServiceName.make("web")] }));
        yield* interruptAtGate(fiber, firstForked, release);
        // The staged scope was recorded as current before the interrupt was
        // delivered, so it is owned (not orphaned) and still open.
        expect(staged).toHaveLength(1);
        expect(yield* lifecycle.current).toBe(staged[0]);
        expect(closed).toHaveLength(0);
        yield* lifecycle.closeCurrent;
        expect(closed).toEqual(staged);
      }),
    ),
  );
});
