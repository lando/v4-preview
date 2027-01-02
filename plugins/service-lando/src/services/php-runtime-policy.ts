import { AppFeatureMutationConflictError } from "@lando/sdk/errors";
import { type ServiceConfig, sameImageReference } from "@lando/sdk/schema";
import type { AppFeatureServiceView } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { type PhpVia, phpImageFor } from "./default-images.ts";

export const PHP_RUNTIME_POLICY_KEY = "@lando/service-lando/php-runtime-policy";

export const PhpRuntimePolicy = Schema.Struct({
  artifactSource: Schema.Literals(["stock", "image", "context-build"]),
  processAuthority: Schema.Literals(["lando", "authored", "image-default"]),
  reference: Schema.optionalKey(Schema.String),
  logMode: Schema.Literals(["apache-console", "fpm-shared-stderr", "console-only"]),
});
export type PhpRuntimePolicy = typeof PhpRuntimePolicy.Type;

export const phpArtifactSource = (
  service: Pick<ServiceConfig, "image" | "build">,
  version: string,
  via: PhpVia = "apache",
): PhpRuntimePolicy["artifactSource"] => {
  const { build, image } = service;
  if (build !== undefined && "context" in build) return "context-build";
  // The planner writes the Apache tag for every via mode. An author can name the one that via runs.
  const stock = [phpImageFor(version, "apache"), phpImageFor(version, via)];
  return image === undefined || stock.some((reference) => sameImageReference(image, reference))
    ? "stock"
    : "image";
};

/** Resolve ownership once; the catalog image may already be stamped on this config. */
export const resolvePhpRuntimePolicy = (
  service: ServiceConfig,
  version: string,
  via: PhpVia,
): PhpRuntimePolicy => {
  const artifactSource = phpArtifactSource(service, version, via);
  const processAuthority =
    service.command !== undefined || service.entrypoint !== undefined
      ? "authored"
      : artifactSource === "stock"
        ? "lando"
        : "image-default";
  const reference =
    artifactSource === "stock"
      ? phpImageFor(version, via)
      : artifactSource === "image"
        ? service.image
        : undefined;
  return Object.freeze({
    artifactSource,
    processAuthority,
    ...(reference === undefined ? {} : { reference }),
    logMode:
      processAuthority !== "lando" || via === "cli"
        ? "console-only"
        : via === "apache"
          ? "apache-console"
          : "fpm-shared-stderr",
  });
};

/** Selected PHP services must carry the resolver's facts, never reconstruct them from config. */
export const readPhpRuntimePolicy = (
  service: AppFeatureServiceView,
  feature: string,
): Effect.Effect<PhpRuntimePolicy, AppFeatureMutationConflictError> => {
  const parsed = Schema.decodeUnknownResult(PhpRuntimePolicy)(
    service.resolutionMetadata?.[PHP_RUNTIME_POLICY_KEY],
    { onExcessProperty: "error" },
  );
  if (Result.isSuccess(parsed)) return Effect.succeed(parsed.success);
  return Effect.fail(
    new AppFeatureMutationConflictError({
      feature,
      service: service.serviceName,
      field: "resolutionMetadata",
      message: "Selected PHP service has missing or invalid resolved runtime policy.",
      remediation:
        "Resolve the PHP service type before applying app features; preserve its resolution metadata.",
    }),
  );
};
