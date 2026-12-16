import type { StartedServiceArtifact } from "@lando/sdk/schema";
import { Context, Effect } from "effect";
import type { RealizedArtifact } from "./build-artifact-runner.ts";

type ArtifactOutcomes = Map<string, StartedServiceArtifact>;

export const ArtifactOutcomesRef = Context.Reference<ArtifactOutcomes | undefined>(
  "@lando/engine/ArtifactOutcomes",
  { defaultValue: () => undefined },
);

/** Keep results from early builds visible during activation, including through nested operations. */
export const withArtifactOutcomes = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  const existing = yield* ArtifactOutcomesRef;
  if (existing !== undefined) return yield* effect;
  return yield* effect.pipe(
    Effect.provideService(ArtifactOutcomesRef, new Map<string, StartedServiceArtifact>()),
  );
});

const startedServiceArtifact = (
  { ref, digest }: RealizedArtifact,
  outcome: StartedServiceArtifact["outcome"],
): StartedServiceArtifact => ({
  ref,
  ...(digest === undefined ? {} : { digest }),
  outcome,
});

export const resolvedArtifactOutcome = (artifact: RealizedArtifact, built: boolean): StartedServiceArtifact =>
  startedServiceArtifact(artifact, built ? "built" : "referenced");

export const cachedArtifactOutcome = (
  artifact: RealizedArtifact,
  previous: StartedServiceArtifact | undefined,
): StartedServiceArtifact => {
  if (artifact.origin !== "build") return startedServiceArtifact(artifact, "referenced");
  // A cache hit on an image built earlier in this invocation still counts as built.
  const builtHere =
    previous?.outcome === "built" && previous.ref === artifact.ref && previous.digest === artifact.digest;
  return startedServiceArtifact(artifact, builtHere ? "built" : "reused");
};

export const artifactProgressSummary = (service: string, { outcome }: StartedServiceArtifact): string => {
  switch (outcome) {
    case "built":
      return `Built ${service}`;
    case "reused":
      return `${service} cached`;
    case "referenced":
      return `${service} image ready`;
    default:
      return outcome satisfies never;
  }
};
