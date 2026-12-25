import type { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { type RootRecordEvidence, unclassifiedRecordEvidence } from "../providers/engine-records.ts";
import type { ForeignEngineHolding } from "./missing-app-root-schema.ts";

export type PlacementLookup = (
  providerId: ProviderId,
  root: AbsolutePath,
) => Effect.Effect<RootRecordEvidence | undefined, unknown>;

export const classifyMissingRoot = Effect.fnUntraced(function* (input: {
  readonly root: AbsolutePath;
  readonly providers: ReadonlySet<ProviderId>;
  readonly placement: PlacementLookup;
}) {
  const foreignEngines: (typeof ForeignEngineHolding.Type)[] = [];
  const unverifiedProviders: ProviderId[] = [];
  let hasObserved = false;
  let hasForeign = false;
  for (const providerId of input.providers) {
    const evidence = yield* input
      .placement(providerId, input.root)
      .pipe(Effect.catch(() => Effect.succeed(unclassifiedRecordEvidence)));
    // A host without a classifier keeps the runtime's original observation.
    if (evidence === undefined) continue;
    switch (evidence.kind) {
      case "observed":
        hasObserved = true;
        for (const holding of evidence.foreign) foreignEngines.push({ providerId, recorded: holding.engine });
        break;
      case "foreign":
        hasForeign = true;
        foreignEngines.push({ providerId, recorded: evidence.recorded, current: evidence.current });
        break;
      case "unavailable":
        unverifiedProviders.push(providerId);
        break;
      default:
        evidence satisfies never;
    }
  }
  return {
    observed: foreignEngines.length === 0 && unverifiedProviders.length === 0,
    foreignOnly: hasForeign && !hasObserved,
    foreignEngines,
    unverifiedProviders,
  };
});
