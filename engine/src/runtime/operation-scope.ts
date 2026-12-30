import { Context, Effect } from "effect";
import type { EnvFileContent } from "../planner/env-file-reader.ts";
import type { ProviderSelections } from "../providers/selection-cache.ts";

/** What one command, or one operation that a library host calls, keeps for all its steps. */
interface OperationScope {
  /** The providers it may reuse. */
  readonly providers: ProviderSelections;
  /** What each named pipe gave, by path. A pipe may have nothing for a second reader. */
  readonly pipes: Map<string, EnvFileContent>;
}

/** Outside a scope, every selection builds its own provider and every plan reads its own pipes. */
export const CurrentOperationScope = Context.Reference<OperationScope | undefined>(
  "@lando/engine/CurrentOperationScope",
  { defaultValue: () => undefined },
);

/** Run a command with its own scope, never an outer command's. */
export const withFreshOperationScope = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    Effect.provideService(effect, CurrentOperationScope, { providers: new WeakMap(), pipes: new Map() }),
  );

/** Run one engine operation inside the calling command's scope, or in its own when a library host calls it. */
export const withOperationScope = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(CurrentOperationScope, (existing) =>
    existing === undefined ? withFreshOperationScope(effect) : effect,
  );

/** Run a session whose reads must each see the current state; the work inside opens its own scopes. */
export const withoutOperationScope = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, CurrentOperationScope, undefined);
