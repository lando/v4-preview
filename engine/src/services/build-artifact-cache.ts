import { mapFailures } from "@lando/sdk/command-result";
import type { ArtifactBuildError } from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import { ProviderId } from "@lando/sdk/schema";
import {
  PathsService,
  type ProviderArtifactRef,
  type ProviderError,
  type PulledArtifact,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { Cause, Effect } from "effect";
import {
  type ArtifactBuildStep,
  type RedactedBuildContext,
  publishArtifactBuildStepSkip,
} from "./build-artifact-events.ts";
import { withBuiltArtifactsLock } from "./build-artifact-lock.ts";
import { artifactProgress, cachedArtifactOutcome } from "./build-artifact-outcomes.ts";
import { type ArtifactResultsBucket, useArtifactBuildResult } from "./build-artifact-results.ts";
import type { RealizedArtifact } from "./build-artifact-runner.ts";
import type { BuildServiceInput } from "./build-artifact-service.ts";
import { type BuildKeyProvider, artifactBuildIdentity, buildAppFor } from "./build-key.ts";
import { type ArtifactBuildResult, buildResultsError } from "./build-results.ts";
import { buildTranscriptExists } from "./build-transcript.ts";

export const cachedArtifact = (service: ServicePlan, complete: ArtifactBuildResult): RealizedArtifact => {
  const digest =
    complete.artifactDigest ??
    (service.artifact?.kind === "ref" && service.artifact.ref === complete.artifactRef
      ? service.artifact.digest
      : undefined);
  return {
    providerId: ProviderId.make(complete.providerId),
    ref: complete.artifactRef,
    ...(digest === undefined ? {} : { digest }),
    ...(complete.artifactOrigin === undefined ? {} : { origin: complete.artifactOrigin }),
  };
};

export const buildStepFor = (
  provider: BuildKeyProvider,
  service: ServicePlan,
  plan: AppPlanBase,
): Effect.Effect<ArtifactBuildStep, ArtifactBuildError> =>
  artifactBuildIdentity(provider, service, buildAppFor(plan)).pipe(
    Effect.map((identity) => ({ phase: "artifact" as const, service, ...identity })),
  );

export const serviceWithResolvedDigest = (
  service: ServicePlan,
  sourceArtifact: ProviderArtifactRef | undefined,
): ServicePlan => {
  if (service.artifact?.kind !== "ref" || sourceArtifact?.digest === undefined) return service;
  return { ...service, artifact: { ...service.artifact, digest: sourceArtifact.digest } };
};

export const sourceIdentityMatches = (
  complete: ArtifactBuildResult,
  service: ServicePlan,
  sourceArtifact: ProviderArtifactRef | undefined,
): boolean => {
  const planned = service.artifact;
  if (planned?.kind !== "ref") return true;
  const resolvedDigest = sourceArtifact?.digest ?? planned.digest;
  return (
    resolvedDigest !== undefined &&
    complete.sourceArtifactRef === planned.ref &&
    complete.sourceArtifactDigest === resolvedDigest
  );
};

export const sourceArtifactReceipt = (service: ServicePlan, source: ProviderArtifactRef | undefined) => {
  if (service.artifact?.kind !== "ref") return {};
  const digest = source?.digest ?? service.artifact.digest;
  return {
    sourceArtifactRef: service.artifact.ref,
    ...(digest === undefined ? {} : { sourceArtifactDigest: digest }),
  };
};

export const producedImagePresent = (
  provider: RuntimeProviderShape,
  complete: ArtifactBuildResult,
): Effect.Effect<boolean, ProviderError> =>
  complete.artifactOrigin !== "build"
    ? Effect.succeed(true)
    : provider.pullArtifact({ ref: complete.artifactRef, policy: "never" }).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          cause.reasons.every(Cause.isFailReason) ? Effect.succeed(false) : Effect.failCause(cause),
        ),
      );

export const reuseCachedArtifact = Effect.fnUntraced(function* (
  input: BuildServiceInput,
  step: ArtifactBuildStep,
  {
    bucket,
    owner,
    sourceArtifact,
    context,
  }: {
    readonly bucket: ArtifactResultsBucket;
    readonly owner: string;
    readonly sourceArtifact: PulledArtifact | undefined;
    readonly context: RedactedBuildContext;
  },
) {
  const { provider, service, paths, events, progress } = input;
  const { buildKey } = step;
  // A forced build applies once per operation, including an early ephemeral step.
  if (buildKey !== input.previousBuildKey && (input.refresh || service.pullPolicy === "build"))
    return undefined;
  if (
    !input.cachedArtifacts.some(
      (entry) =>
        entry.providerId === provider.id &&
        entry.service === service.name &&
        entry.buildKey === buildKey &&
        entry.outcome === "complete",
    )
  )
    return undefined;
  const hit = yield* withBuiltArtifactsLock(
    useArtifactBuildResult(
      bucket,
      { owner, providerId: String(provider.id), buildKey, service: service.name },
      (candidate) =>
        sourceIdentityMatches(candidate, service, sourceArtifact)
          ? producedImagePresent(provider, candidate)
          : Effect.succeed(false),
    ),
  ).pipe(
    Effect.provideService(PathsService, paths),
    mapFailures((cause) => buildResultsError(provider.id, cause)),
  );
  if (hit === undefined) return undefined;
  const complete = hit.entry;
  input.activity.dropped ||= hit.dropped.length > 0;
  const artifact = cachedArtifact(service, complete);
  const outcome = cachedArtifactOutcome(artifact, input.artifacts.get(service.name));
  // A cache hit advertises the transcript recorded by the run that produced it and opens nothing.
  const recordedTranscript = (yield* buildTranscriptExists(complete.transcriptPath))
    ? complete.transcriptPath
    : undefined;
  yield* progress.startTask(service, recordedTranscript);
  yield* publishArtifactBuildStepSkip(events, context, step);
  yield* progress.completeTask(service, artifactProgress(service.name, outcome));
  return { artifact, outcome };
});
