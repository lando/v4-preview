/**
 * What a Lando build provides to a self-contained plugin authoring project, and the
 * asset names that carry it. The list is explicit: the kit never copies an arbitrary
 * `node_modules` tree, and every version comes from the installed manifest.
 */
export interface AuthoringKitPackageSpec {
  /** Directory name under the build's `node_modules`. */
  readonly name: string;
  /** Directory name this package takes in the authoring project's `node_modules`. */
  readonly installAs?: string;
  /** Package name an aliased install must carry (the lock entry and manifest must agree). */
  readonly aliasTarget?: string;
  /**
   * Package whose dependency edge on this alias the project overrides. A direct pin would
   * also publish the alias's `bin` entries, so the alias reaches the project scoped to that
   * one edge instead.
   */
  readonly aliasOwner?: string;
  /** Restrict the payload to this directory plus the package's root metadata files. */
  readonly subtree?: string;
}

/** Packages every authoring project needs to typecheck, test, and build a plugin. */
export const AUTHORING_KIT_PACKAGES: readonly AuthoringKitPackageSpec[] = [
  { name: "effect", subtree: "dist" },
  { name: "@types/bun" },
  { name: "bun-types" },
  { name: "@types/node" },
  { name: "undici-types" },
  { name: "semver" },
  { name: "@types/semver" },
  // The TypeScript 7 distribution installs as `typescript`; its native compiler is the
  // target-shaped package below, and the wrapper refuses to run without it.
  { name: "@typescript/native", installAs: "typescript", aliasTarget: "typescript" },
  // `@lando/sdk/test` loads the TypeScript 6 compiler API through this optional peer.
  { name: "@typescript/typescript6" },
  { name: "@typescript/old", aliasTarget: "typescript", aliasOwner: "@typescript/typescript6" },
];

const TYPESCRIPT_PLATFORM_TOKENS: Readonly<Record<string, string>> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-arm64": "linux-arm64",
  "linux-x64": "linux-x64",
  "windows-arm64": "win32-arm64",
  "windows-x64": "win32-x64",
};

/** The native TypeScript 7 compiler package for a release target id (`linux-x64`, `windows-arm64`). */
export const typescriptPlatformPackage = (target: string): string => {
  const token = TYPESCRIPT_PLATFORM_TOKENS[target];
  if (token === undefined) throw new Error(`No TypeScript platform package is known for target ${target}.`);
  return `@typescript/typescript-${token}`;
};

/** Every package the kit carries for one release target. */
export const authoringKitPackageSpecs = (target: string): readonly AuthoringKitPackageSpec[] => [
  ...AUTHORING_KIT_PACKAGES,
  { name: typescriptPlatformPackage(target) },
];

/**
 * The compiler wrapper resolves its native executable from this target package's `lib`
 * directory and its own `bin` names. Extraction writes every file owner-readable only,
 * so these paths need their POSIX executable bit back.
 */
export const typescriptPlatformExecutables = (
  target: string,
  binNames: readonly string[],
): readonly string[] =>
  binNames.map(
    (name) =>
      `nm/${typescriptPlatformPackage(target)}/lib/${name}${target.startsWith("windows-") ? ".exe" : ""}`,
  );

/** Host release target id (`linux-x64`, `windows-arm64`) for a source-mode Lando. */
export const hostReleaseTarget = (platform: string = process.platform, arch: string = process.arch): string =>
  `${platform === "win32" ? "windows" : platform}-${arch}`;

export const installDirectoryName = (spec: AuthoringKitPackageSpec): string => spec.installAs ?? spec.name;

const ROOT_METADATA_FILE = /^(?:package\.json|(?:licen[cs]e|notice|copying|third[_-]?party|readme)[^/]*)$/iu;
const SKIPPED_FILE = /\.(?:map|tsbuildinfo)$/u;

/**
 * Keep root metadata (licenses included) for every package, and only the compiled
 * subtree of a package whose sources are not part of the runtime surface.
 */
export const includesPackageFile = (spec: AuthoringKitPackageSpec, relativePath: string): boolean => {
  if (SKIPPED_FILE.test(relativePath)) return false;
  if (spec.subtree === undefined) return true;
  if (relativePath.startsWith(`${spec.subtree}/`)) return true;
  return !relativePath.includes("/") && ROOT_METADATA_FILE.test(relativePath);
};

export const KIT_ASSET_PREFIX = "lando-plugin-authoring-kit";
export const KIT_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

export const kitAssetNames = (digest: string): { readonly descriptor: string; readonly archive: string } => ({
  descriptor: `${KIT_ASSET_PREFIX}-${digest}.descriptor.gz`,
  archive: `${KIT_ASSET_PREFIX}-${digest}.tar.gz`,
});

/**
 * Bun renames an embedded asset to `<stem>-<hash>.<ext>` when compiling, so both patterns
 * accept that suffix; the digest stays the one the packer chose.
 */
export const KIT_DESCRIPTOR_PATTERN =
  /^lando-plugin-authoring-kit-([a-f0-9]{64})\.descriptor(?:-[a-z0-9]+)?\.gz$/u;
export const KIT_ARCHIVE_PATTERN = /^lando-plugin-authoring-kit-([a-f0-9]{64})\.tar(?:-[a-z0-9]+)?\.gz$/u;

/** Directory inside the plugin project that holds Lando's vendored SDK archive. */
export const KIT_VENDOR_DIRECTORY = "vendor";

export const sdkVendorFileName = (sdkDigest: string): string => `lando-sdk-${sdkDigest}.tgz`;

export const sdkVendorSpecifier = (sdkDigest: string): string =>
  `file:./${KIT_VENDOR_DIRECTORY}/${sdkVendorFileName(sdkDigest)}`;

/**
 * A plugin project is Lando-managed when it pins the SDK through Lando's own vendored
 * archive. The digest in the file name is the content identity, so a clone keeps the
 * SDK the project was created with instead of silently adopting another build's.
 */
export const MANAGED_SDK_SPECIFIER = /^file:\.\/vendor\/lando-sdk-([a-f0-9]{64})\.tgz$/u;

/** Marker inside the SDK package recording the normalized content it was packed from. */
export const SDK_MARKER_FILE = ".lando-authoring-sdk.json";

/** Install record inside the project's `node_modules`, naming what Lando wrote there. */
export const KIT_RECORD_FILE = ".lando-plugin-authoring.json";

/** Advisory lock name, resolved inside the project's `node_modules`. */
export const KIT_LOCK_FILE = ".lando-plugin-authoring";

/**
 * `bun run` puts this directory on PATH, so a package script can name `tsc` without a
 * host toolchain. The shim execs the native compiler directly, so it needs no runtime.
 */
export const KIT_BIN_DIRECTORY = ".bin";

export const typescriptShimName = (platform: string = process.platform): string =>
  platform === "win32" ? "tsc.cmd" : "tsc";

/**
 * `tsc -b` in a package script reaches this shim. Derived from the native executable the
 * descriptor already records, so it can never point at a different compiler.
 */
export const typescriptShim = (input: {
  readonly executables: readonly string[];
  readonly platform?: string;
}): string | undefined => {
  const platform = input.platform ?? process.platform;
  const executable = input.executables.find((path) => /\/lib\/tsc(?:\.exe)?$/u.test(path));
  if (executable === undefined) return undefined;
  const target = executable.replace(/^nm\//u, "").replaceAll("/", platform === "win32" ? "\\" : "/");
  return platform === "win32"
    ? `@echo off\r\n"%~dp0..\\${target}" %*\r\n`
    : `#!/bin/sh\ncase $0 in */*) d=\${0%/*} ;; *) d=. ;; esac\nexec "$d/../${target}" "$@"\n`;
};
