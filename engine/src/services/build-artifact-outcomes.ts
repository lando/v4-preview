import type { StartedServiceArtifact } from "@lando/sdk/schema";
import { Context, Effect } from "effect";
import type { RealizedArtifact } from "./build-artifact-runner.ts";

type ArtifactOutcomeMap = Map<string, StartedServiceArtifact>;
type InvocationArtifactOutcomes = Map<string, ArtifactOutcomeMap>;

export const ArtifactOutcomesRef = Context.Reference<InvocationArtifactOutcomes | undefined>(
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
    Effect.provideService(ArtifactOutcomesRef, new Map<string, ArtifactOutcomeMap>()),
  );
});

/** The invocation-local outcome map for one app; other apps built in the same scope stay separate. */
export const artifactOutcomesForPlan = (
  invocation: InvocationArtifactOutcomes | undefined,
  planId: string,
): ArtifactOutcomeMap => {
  const existing = invocation?.get(planId);
  if (existing !== undefined) return existing;
  const outcomes: ArtifactOutcomeMap = new Map();
  invocation?.set(planId, outcomes);
  return outcomes;
};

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

export const artifactProgress = (
  service: string,
  { outcome }: StartedServiceArtifact,
): { readonly summary: string; readonly disposition?: "cached" } => {
  switch (outcome) {
    case "built":
      return { summary: `Built ${service}` };
    case "reused":
      return { summary: `${service} cached`, disposition: "cached" };
    case "referenced":
      return { summary: `${service} image ready` };
    default:
      return outcome satisfies never;
  }
};
