import type { StartedServiceArtifact } from "@lando/sdk/schema";
import { Context, Effect } from "effect";

/** One invocation's resolved image outcome per service, never persisted with a plan. */
export type ArtifactOutcomes = Map<string, StartedServiceArtifact>;

export const ArtifactOutcomesRef = Context.Reference<ArtifactOutcomes | undefined>(
  "@lando/engine/ArtifactOutcomes",
  { defaultValue: () => undefined },
);

/**
 * Gives an invocation one result map shared by its early builds and its activation. A nested
 * operation reuses the outer map instead of hiding the outcomes the outer operation already saw.
 */
export const withArtifactOutcomes = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  const existing = yield* ArtifactOutcomesRef;
  if (existing !== undefined) return yield* effect;
  return yield* effect.pipe(
    Effect.provideService(ArtifactOutcomesRef, new Map<string, StartedServiceArtifact>()),
  );
});
