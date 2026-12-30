import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { AbsolutePath, ServicePlan } from "@lando/sdk/schema";
import { Context, Effect, Predicate } from "effect";
import { buildContextContentDigest } from "./build-context.ts";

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
    ? {
        source: retained.source,
        contextDigest: typeof retained.contextDigest === "string" ? retained.contextDigest : undefined,
      }
    : undefined;
};

export const createArtifactIdentity = (service: ServicePlan): string => {
  const identity = artifactInputIdentity(service);
  return retainedSource(service, identity)?.source ?? identity;
};

export const retainedBuildContextDigest = (service: ServicePlan) =>
  retainedSource(service, artifactInputIdentity(service))?.contextDigest;

const DesiredContexts = Context.Reference<Map<AbsolutePath, string> | undefined>(
  "@lando/container-runtime/DesiredContexts",
  { defaultValue: () => undefined },
);

/** Validation and replacement use the same desired inputs, never a previous restore's observations. */
export const withArtifactSourceSnapshot = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => Effect.provideService(body, DesiredContexts, new Map<AbsolutePath, string>()));

/** A retained source is evidence only for the exact output it was projected onto. */
export const matchesArtifactSource = Effect.fnUntraced(function* (
  realized: ServicePlan,
  desired: ServicePlan,
) {
  const retained = retainedSource(realized, artifactInputIdentity(realized));
  if (
    retained?.source !== artifactInputIdentity(desired) ||
    canonicalJson(artifactBuildSettings(realized)) !== canonicalJson(artifactBuildSettings(desired))
  )
    return false;
  if (desired.artifact?.kind !== "build") return true;
  if (retained.contextDigest === undefined) return false;
  const { context } = desired.artifact;
  const contexts = yield* DesiredContexts;
  const observed = contexts?.get(context);
  if (observed !== undefined) return observed === retained.contextDigest;
  const digest = yield* Effect.tryPromise(() => buildContextContentDigest(context)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (digest !== retained.contextDigest) return false;
  contexts?.set(context, digest);
  return true;
});

export const retainCreateArtifactIdentity = (
  source: ServicePlan,
  realized: ServicePlan,
  contextDigest?: string,
): ServicePlan => ({
  ...realized,
  extensions: {
    ...realized.extensions,
    [CREATE_ARTIFACT_IDENTITY]: {
      source: createArtifactIdentity(source),
      realized: artifactInputIdentity(realized),
      ...(contextDigest === undefined ? {} : { contextDigest }),
    },
  },
});
