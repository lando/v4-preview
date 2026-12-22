import { join } from "node:path";

import { Schema } from "effect";

import sourceManifestData from "../runtime-bundle-sources.json" with { type: "json" };

/** Installation version marker shared with runtime-extract. */
export const RUNTIME_INSTALLED_VERSION_MARKER = ".runtime-installed-version" as const;

const Digest = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/u)));
const Size = Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(0)));
const HttpsUrl = Schema.String.pipe(Schema.check(Schema.isPattern(/^https:\/\//u)));
const SafeName = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u)));

const LicenseText = Schema.Struct({
  file: SafeName,
  sha256: Digest,
});

const License = Schema.Struct({
  spdx: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  source: HttpsUrl,
  texts: Schema.Array(LicenseText).pipe(Schema.check(Schema.isMinLength(1))),
});

/**
 * The verification pin for the helper shipped inside Linux runtime bundles.
 * The bundle recipe source manifest also names where the assembler fetched
 * the helper; the installed provider only verifies the shipped binary and
 * its notices against this pin and never downloads the helper itself.
 */
const Package = Schema.Struct({
  binarySha256: Digest,
  binarySizeBytes: Size,
  elfMachine: Schema.Literals([62, 183]),
  version: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  license: License,
});

const BundleGroup = Schema.Struct({
  components: Schema.Array(Schema.Unknown),
});

const SourceManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  runtimeVersion: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  bundles: Schema.Struct({
    "linux-x64": BundleGroup,
    "linux-arm64": BundleGroup,
  }),
});

export type CatatonitPackage = Schema.Schema.Type<typeof Package>;

const decodeSource = Schema.decodeUnknownSync(SourceManifest);
const decodeComponent = Schema.decodeUnknownSync(
  Schema.Struct({ name: Schema.Literal("catatonit"), ...Package.fields }),
);

const findCatatonitComponent = (components: ReadonlyArray<unknown>): CatatonitPackage => {
  for (const entry of components) {
    if (typeof entry !== "object" || entry === null || !("name" in entry) || entry.name !== "catatonit") {
      continue;
    }
    const { name: _name, ...pkg } = decodeComponent(entry);
    return pkg;
  }
  throw new Error("runtime-bundle-sources.json is missing a Linux catatonit component.");
};

const sourceManifest = decodeSource(sourceManifestData);
const packages = {
  x64: findCatatonitComponent(sourceManifest.bundles["linux-x64"].components),
  arm64: findCatatonitComponent(sourceManifest.bundles["linux-arm64"].components),
} as const;

export const CATATONIT_MANIFEST = {
  schemaVersion: 1 as const,
  toolVersion: packages.x64.version,
  /** Recipe version that ships catatonit inside the Linux runtime payload. */
  recipeRuntimeVersion: sourceManifest.runtimeVersion,
  packages,
} as const;

export const managedCatatonitPath = (runtimeBinDir: string): string => join(runtimeBinDir, "catatonit");

export const managedCatatonitNoticesDir = (runtimeBinDir: string): string =>
  join(runtimeBinDir, "licenses", "catatonit");

export const runtimeInstalledVersionPath = (runtimeBinDir: string): string =>
  join(runtimeBinDir, RUNTIME_INSTALLED_VERSION_MARKER);

/** First Linux runtime payload that ships catatonit; every later runtime ships it too. */
const FIRST_NATIVE_INIT_HELPER_RUNTIME_VERSION = "0.1.8" as const;

/** True when the runtime version is a helper-bearing Linux payload. */
export const runtimeRecipeIncludesNativeInitHelper = (version: string): boolean =>
  Bun.semver.satisfies(version, `>=${FIRST_NATIVE_INIT_HELPER_RUNTIME_VERSION}`);

export const catatonitPackageForArch = (arch: string): CatatonitPackage | undefined => {
  if (arch === "x64" || arch === "amd64") return CATATONIT_MANIFEST.packages.x64;
  if (arch === "arm64") return CATATONIT_MANIFEST.packages.arm64;
  return undefined;
};
