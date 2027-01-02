import { AppFeatureMutationConflictError } from "@lando/sdk/errors";
import { type ServiceConfig, canonicalImageReference, sameImageReference } from "@lando/sdk/schema";
import type { AppFeatureServiceView } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import {
  PHP_STOCK_DEBIAN_SUITE,
  type PhpDebianSuite,
  type PhpVia,
  type SupportedPhpVersion,
  phpImageFor,
} from "./default-images.ts";

export const PHP_RUNTIME_POLICY_KEY = "@lando/service-lando/php-runtime-policy";
export const PhpBaseFamily = Schema.Literals(["debian-bookworm", "debian-bullseye", "debian-trixie"]);
export type PhpBaseFamily = typeof PhpBaseFamily.Type;

/** The base families a stock image can have, each with the suite Lando's PHP build steps target there. */
const STOCK_FAMILY_SUITES: { readonly [Suite in PhpDebianSuite as `debian-${Suite}`]: Suite } = {
  "debian-bookworm": "bookworm",
  "debian-trixie": "trixie",
};

const BaseFamilyEvidence = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("known"),
    family: Schema.Literals(["debian-bookworm", "debian-trixie"]),
    evidence: Schema.Literal("stock"),
  }),
  Schema.Struct({
    kind: Schema.Literal("known"),
    family: PhpBaseFamily,
    evidence: Schema.Literal("canonical-reference"),
  }),
  Schema.Struct({
    kind: Schema.Literal("unknown"),
    reason: Schema.Literals(["replacement-build", "unproven-image-family"]),
  }),
]);

export const PhpRuntimePolicy = Schema.Struct({
  artifactSource: Schema.Literals(["stock", "image", "context-build"]),
  processAuthority: Schema.Literals(["lando", "authored", "image-default"]),
  baseFamily: BaseFamilyEvidence,
  reference: Schema.optionalKey(Schema.String),
  logMode: Schema.Literals(["apache-console", "fpm-shared-stderr", "console-only"]),
});
export type PhpRuntimePolicy = typeof PhpRuntimePolicy.Type;

/** The Debian suite of a stock PHP image, or `undefined` when the author owns the image. */
export const phpStockSuiteOf = ({ baseFamily }: PhpRuntimePolicy): PhpDebianSuite | undefined =>
  baseFamily.kind === "known" && baseFamily.evidence === "stock"
    ? STOCK_FAMILY_SUITES[baseFamily.family]
    : undefined;

export const phpArtifactSource = (
  service: Pick<ServiceConfig, "image" | "build">,
  version: SupportedPhpVersion,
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
  version: SupportedPhpVersion,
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
  const tagSuffix =
    reference === undefined
      ? undefined
      : /^docker\.io\/library\/php:[A-Za-z0-9][A-Za-z0-9._-]*-([a-z]+)$/u.exec(
          canonicalImageReference(reference),
        )?.[1];
  const family = `debian-${tagSuffix}`;
  const baseFamily: typeof BaseFamilyEvidence.Type =
    artifactSource === "context-build"
      ? { kind: "unknown", reason: "replacement-build" }
      : artifactSource === "stock"
        ? { kind: "known", family: `debian-${PHP_STOCK_DEBIAN_SUITE[version]}`, evidence: "stock" }
        : Schema.is(PhpBaseFamily)(family)
          ? { kind: "known", family, evidence: "canonical-reference" }
          : { kind: "unknown", reason: "unproven-image-family" };
  return Object.freeze({
    artifactSource,
    processAuthority,
    baseFamily: Object.freeze(baseFamily),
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
