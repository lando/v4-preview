import { Effect, Exit, Ref, Scope, Semaphore } from "effect";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";

/**
 * Per-handle lifecycle controller. The active and held generations are all
 * children of the handle scope. Use `withStagedScope` for a scope that may not
 * become current, or mask the fork and immediate ownership transfer together.
 */
export interface AppLifecycle {
  readonly serialize: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly current: Effect.Effect<Scope.Closeable | undefined>;
  readonly closeManaged: Effect.Effect<void>;
  /** Forgetting native claims can hold only the current generation against destroy's close. */
  readonly destroyScope: {
    readonly close: Effect.Effect<void>;
    readonly retain: Effect.Effect<void>;
  };
  readonly stageFresh: Effect.Effect<Scope.Closeable>;
  /** A regular launch takes ownership without closing generations held for another store. */
  readonly activate: (scope: Scope.Closeable) => Effect.Effect<void>;
  readonly replaceCurrent: (scope: Scope.Closeable) => Effect.Effect<void>;
  readonly discardStaged: (scope: Scope.Closeable) => Effect.Effect<void>;
}

export const withStagedScope = <A, E, R>(
  lifecycle: AppLifecycle,
  use: (scope: Scope.Closeable) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.acquireUseRelease(lifecycle.stageFresh, use, lifecycle.discardStaged);

interface ManagedScopes {
  readonly active: Scope.Closeable | undefined;
  readonly held: readonly Scope.Closeable[];
}

export const makeAppLifecycle = Effect.fnUntraced(function* (
  handleScope: Scope.Scope,
): Effect.fn.Return<AppLifecycle> {
  const mutex = yield* Semaphore.make(1);
  const empty: ManagedScopes = { active: undefined, held: [] };
  const scopes = yield* Ref.make(empty);
  const close = (scope: Scope.Closeable | undefined) =>
    scope === undefined ? Effect.void : Scope.close(scope, Exit.void);
  const closeAll = ({ active, held }: ManagedScopes) =>
    runAllAndMergeFailures([close(active), ...held.map(close)]);

  const closeManaged = Ref.getAndSet(scopes, empty).pipe(Effect.flatMap(closeAll), Effect.uninterruptible);

  const stageFresh: Effect.Effect<Scope.Closeable> = Scope.fork(handleScope, "sequential").pipe(
    Effect.uninterruptible,
  );

  const replaceCurrent = (scope: Scope.Closeable): Effect.Effect<void> =>
    Ref.getAndSet(scopes, { active: scope, held: [] }).pipe(
      Effect.flatMap(({ active, held }) => closeAll({ active: active === scope ? undefined : active, held })),
      Effect.uninterruptible,
    );

  const discardStaged = (scope: Scope.Closeable): Effect.Effect<void> =>
    Ref.get(scopes).pipe(
      Effect.flatMap(({ active, held }) =>
        active === scope || held.includes(scope) ? Effect.void : close(scope),
      ),
      Effect.uninterruptible,
    );

  return {
    serialize: (effect) => mutex.withPermits(1)(effect),
    current: Ref.get(scopes).pipe(Effect.map(({ active }) => active)),
    closeManaged,
    destroyScope: {
      close: Ref.modify(scopes, ({ active, held }) => [active, { active: undefined, held }]).pipe(
        Effect.flatMap(close),
        Effect.uninterruptible,
      ),
      retain: Ref.update(scopes, (state) =>
        state.active === undefined ? state : { active: undefined, held: [...state.held, state.active] },
      ),
    },
    stageFresh,
    activate: (scope) =>
      Ref.modify(scopes, ({ active, held }) => [
        active === scope ? undefined : active,
        { active: scope, held },
      ]).pipe(Effect.flatMap(close), Effect.uninterruptible),
    replaceCurrent,
    discardStaged,
  };
});
