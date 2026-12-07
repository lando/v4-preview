import { retainCreateArtifactIdentity } from "@lando/container-runtime/create-fingerprint";
import type { ProviderInternalError } from "@lando/sdk/errors";
import type { AppPlan, ArtifactRef as PlannedArtifactRef, ServicePlan } from "@lando/sdk/schema";
import type {
  ArtifactBuildRequest,
  ProviderArtifactRef,
  ProviderError,
  RuntimeProviderShape,
} from "@lando/sdk/services";
import { Effect, Predicate } from "effect";

import { artifactBuildStepsFor } from "./build-key.ts";

const CA_BUNDLE_PATH = "/etc/lando/certs/ca-bundle.pem" as const;

const hasTrustStoreBuild = (service: ServicePlan): boolean => {
  const extension = service.extensions["@lando/core/service-features"];
  if (!Predicate.isObject(extension) || !Array.isArray(extension.buildSteps)) return false;
  return extension.buildSteps.some(
    (step) =>
      Predicate.isObject(step) &&
      step.id === "lando.security:trust-store" &&
      step.phase === "build" &&
      Array.isArray(step.caFiles) &&
      step.caFiles.length > 0,
  );
};

interface ProviderBuildInput {
  readonly provider: RuntimeProviderShape;
  readonly plan: AppPlan;
  readonly service: ServicePlan;
  readonly buildKey: string;
  readonly ref: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly contextTrees?: ArtifactBuildRequest["contextTrees"];
  readonly contextFiles?: ArtifactBuildRequest["contextFiles"];
  readonly resolvedSource?: ProviderArtifactRef;
  readonly onOutput?: (text: string) => Effect.Effect<void, ProviderInternalError>;
}

/**
 * A provider artifact plus its planned provenance. `origin: "build"` is set only for an image the
 * provider produced, so bring-up never contacts a registry for it; an acquired source ref has none.
 */
export type RealizedArtifact = ProviderArtifactRef & Pick<PlannedArtifactRef, "origin">;

export const dispatchesArtifactBuild = (service: ServicePlan): boolean =>
  service.artifact?.kind !== "ref" || artifactBuildStepsFor(service).length > 0;

export const runProviderBuild = Effect.fn("RuntimeProvider.buildArtifact")(function* (
  input: ProviderBuildInput,
): Effect.fn.Return<RealizedArtifact, ProviderError> {
  const { provider, plan, service, buildKey, resolvedSource } = input;
  const artifact = service.artifact;
  if (artifact?.kind === "ref" && !dispatchesArtifactBuild(service)) {
    if (resolvedSource !== undefined) {
      return resolvedSource.digest !== undefined || artifact.digest === undefined
        ? resolvedSource
        : { ...resolvedSource, digest: artifact.digest };
    }
    if (provider.capabilities.artifactPull) {
      const pulled = yield* provider.pullArtifact({ ref: artifact.ref });
      if (pulled.digest !== undefined || artifact.digest === undefined) return pulled;
      return { ...pulled, digest: artifact.digest };
    }
    return {
      providerId: plan.provider,
      ref: artifact.ref,
      ...(artifact.digest === undefined ? {} : { digest: artifact.digest }),
    };
  }
  const built = yield* Effect.scoped(
    provider.buildArtifact({
      app: plan.id,
      service: service.name,
      plan,
      buildKey,
      ref: input.ref,
      labels: input.labels,
      ...(input.contextTrees === undefined ? {} : { contextTrees: input.contextTrees }),
      ...(input.contextFiles === undefined ? {} : { contextFiles: input.contextFiles }),
      ...(input.onOutput === undefined ? {} : { onOutput: input.onOutput }),
    }),
  );
  return { ...built, origin: "build" as const };
});

/** Projects a realized artifact onto the service, keeping the caller's provenance and never inventing it. */
export const serviceWithArtifact = (service: ServicePlan, artifact: RealizedArtifact): ServicePlan => {
  const mounts = hasTrustStoreBuild(service)
    ? service.mounts.filter((mount) => String(mount.target) !== CA_BUNDLE_PATH)
    : service.mounts;
  return retainCreateArtifactIdentity(service, {
    ...service,
    mounts,
    artifact: {
      kind: "ref",
      ref: artifact.ref,
      ...(artifact.digest === undefined ? {} : { digest: artifact.digest }),
      ...(artifact.origin === undefined ? {} : { origin: artifact.origin }),
    },
  });
};
