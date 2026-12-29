import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { ServicePlan } from "@lando/sdk/schema";
import { Predicate } from "effect";

const CREATE_ARTIFACT_IDENTITY = "@lando/container-runtime/create-artifact";

export const buildStepsFor = (service: ServicePlan): ReadonlyArray<unknown> => {
  const extension = service.extensions["@lando/core/service-features"];
  if (!Predicate.isObject(extension)) return [];
  const buildSteps = extension.buildSteps;
  return Array.isArray(buildSteps) ? buildSteps : [];
};

export const artifactStepsFor = (service: ServicePlan) =>
  buildStepsFor(service).filter((step) => !Predicate.isObject(step) || step.phase !== "app");

export const dispatchesArtifactBuild = (service: ServicePlan): boolean =>
  service.artifact?.kind !== "ref" || artifactStepsFor(service).length > 0;

/** Build inputs the service retains when its base and steps have become a local image. */
export const artifactBuildSettings = ({ type, user, buildSecrets, extensions }: ServicePlan) => {
  const features = extensions["@lando/core/service-features"];
  const sources =
    Predicate.isObject(features) && Array.isArray(features.configSources) ? features.configSources : [];
  return {
    type,
    user,
    buildSecrets,
    configSources: sources
      .filter(Predicate.isObject)
      .sort((left, right) => {
        const a = String(left.key);
        const b = String(right.key);
        return a < b ? -1 : a > b ? 1 : 0;
      })
      .map((source) => ({
        key: source.key,
        digest: typeof source.digest === "string" ? source.digest : undefined,
      })),
  };
};

/** The artifact as container identity sees it: provenance metadata never recreates a container. */
export const artifactIdentity = (artifact: ServicePlan["artifact"]) => {
  if (artifact?.kind !== "ref" || artifact.origin === undefined) return artifact;
  const { origin: _origin, ...identity } = artifact;
  return identity;
};

const artifactInputIdentity = (service: ServicePlan): string =>
  sha256Hex(
    canonicalJson({ artifact: artifactIdentity(service.artifact), buildSteps: artifactStepsFor(service) }),
  );

const retainedSource = (service: ServicePlan, identity: string) => {
  const retained = service.extensions[CREATE_ARTIFACT_IDENTITY];
  return Predicate.isObject(retained) && typeof retained.source === "string" && retained.realized === identity
    ? retained.source
    : undefined;
};

export const createArtifactIdentity = (service: ServicePlan): string => {
  const identity = artifactInputIdentity(service);
  return retainedSource(service, identity) ?? identity;
};

/** A retained source is evidence only for the exact output it was projected onto. */
export const matchesArtifactSource = (realized: ServicePlan, desired: ServicePlan): boolean =>
  retainedSource(realized, artifactInputIdentity(realized)) === artifactInputIdentity(desired) &&
  canonicalJson(artifactBuildSettings(realized)) === canonicalJson(artifactBuildSettings(desired));

export const retainCreateArtifactIdentity = (source: ServicePlan, realized: ServicePlan): ServicePlan => ({
  ...realized,
  extensions: {
    ...realized.extensions,
    [CREATE_ARTIFACT_IDENTITY]: {
      source: createArtifactIdentity(source),
      realized: artifactInputIdentity(realized),
    },
  },
});
