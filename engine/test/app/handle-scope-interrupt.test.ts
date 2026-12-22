import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, Deferred, Effect, Fiber, Scope } from "effect";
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
const gatedLifecycle = Effect.fnUntraced(function* (handleScope: Scope.Scope) {
  const real = yield* makeAppLifecycle(handleScope);
  const firstForked = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const staged: Array<Scope.Closeable> = [];
  const closed: Array<Scope.Closeable> = [];
  let forks = 0;
  const lifecycle: AppLifecycle = {
    ...real,
    stageFresh: Effect.gen(function* () {
      const scope = yield* real.stageFresh;
      staged.push(scope);
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          closed.push(scope);
        }),
      );
      forks++;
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
  const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }));
  // Let the interrupt land while the fiber is parked at the gate: with the
  // staging region interruptible it cancels the gate wait and unwinds before
  // any discard is registered; uninterruptible staging defers it until the
  // operation itself, where the discard is already attached.
  yield* Effect.sleep("50 millis");
  yield* Deferred.succeed(release, undefined);
  yield* Fiber.join(interrupting);
});

test("an interrupt between the two forks of a restart discards both staged scopes", async () => {
  const ops: AppOperations = {
    ...appOperations,
    restartApp: (() => Effect.never) as never,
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
        // The handle scope is still open here, so a leaked staged scope would
        // still be open too: both forks must have been discarded, none current.
        expect(staged).toHaveLength(2);
        expect(closed).toEqual(expect.arrayContaining(staged));
        expect(yield* lifecycle.current).toBeUndefined();
      }),
    ),
  );
});

test("an interrupt between fork and record in a selected rebuild records the staged scope", async () => {
  const ops: AppOperations = {
    ...appOperations,
    rebuildApp: (() => Effect.never) as never,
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
