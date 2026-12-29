import type { ProviderId } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Clock, Duration, Effect } from "effect";
import { CurrentOperationScope } from "../runtime/operation-scope.ts";

/**
 * How long a constructed provider is reused. An engine can be replaced behind the same socket while a
 * command waits on a person or keeps running, and ownership checks compare the engine it was built from.
 */
export const PROVIDER_REUSE_WINDOW = Duration.seconds(5);

interface Selection {
  readonly provider: RuntimeProviderShape;
  /** What the provider took from the calling fiber when it was built. */
  readonly captured: ReadonlyArray<unknown>;
  /** Before the build queried the engine, so a slow build never looks fresher than what it saw. */
  readonly requestedAt: number;
}

/** Selections by registry, then provider id: registries for different roots never share one. */
export type ProviderSelections = WeakMap<object, Map<ProviderId, Selection>>;

export const reuseProvider = Effect.fnUntraced(function* <E, R>(input: {
  readonly registry: object;
  readonly id: ProviderId;
  readonly captured: ReadonlyArray<unknown>;
  readonly build: Effect.Effect<RuntimeProviderShape, E, R>;
}): Effect.fn.Return<RuntimeProviderShape, E, R> {
  const selections = (yield* CurrentOperationScope)?.providers;
  if (selections === undefined) return yield* input.build;
  const now = yield* Clock.currentTimeMillis;
  const reusable = selections.get(input.registry)?.get(input.id);
  if (
    reusable !== undefined &&
    now - reusable.requestedAt < Duration.toMillis(PROVIDER_REUSE_WINDOW) &&
    reusable.captured.every((value, index) => value === input.captured[index])
  )
    return reusable.provider;
  const provider = yield* input.build;
  // Reuse saves the engine queries behind an identity. `ensureReady` may replace the runtime a managed
  // provider read its capabilities from, so that one is rebuilt.
  if (provider.engineIdentity !== undefined && provider.ensureReady === undefined) {
    const byId = selections.get(input.registry) ?? new Map<ProviderId, Selection>();
    selections.set(
      input.registry,
      byId.set(input.id, { provider, captured: input.captured, requestedAt: now }),
    );
  }
  return provider;
});

export const forgetProvider = (registry: object, id: ProviderId): Effect.Effect<void> =>
  Effect.map(CurrentOperationScope, (scope) => {
    scope?.providers.get(registry)?.delete(id);
  });
