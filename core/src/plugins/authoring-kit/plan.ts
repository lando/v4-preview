import { join } from "node:path";

import {
  KIT_VENDOR_DIRECTORY,
  authoringKitPackageSpecs,
  includesPackageFile,
  installDirectoryName,
  sdkVendorFileName,
  typescriptPlatformExecutables,
} from "./catalog.ts";
import { type KitManifestFacts, validateKitClosure } from "./closure.ts";
import { AUTHORING_KIT_SCHEMA_VERSION, type KitDescriptor, kitDigest } from "./descriptor.ts";
import { type PackedSdk, packSdk } from "./sdk-package.ts";

export interface AuthoringKitFile {
  /** Path relative to the staging root (`nm/<package>/…` or `vendor/…`). */
  readonly path: string;
  readonly source?: string;
  readonly bytes?: Uint8Array;
}

export type AuthoringKitPayload =
  | { readonly kind: "files"; readonly files: readonly AuthoringKitFile[] }
  | { readonly kind: "archive"; readonly bytes: Uint8Array };

export interface AuthoringKitPlan {
  readonly descriptor: KitDescriptor;
  /** Builds the install payload on demand; a warm project never calls it. */
  readonly payload: () => Promise<AuthoringKitPayload>;
}

/** One installed resolution as the workspace lockfile records it. */
export interface LockedResolution {
  readonly name: string;
  readonly version: string;
}

export interface AuthoringKitPlanInput {
  /** Release target id, e.g. `linux-x64`. */
  readonly target: string;
  /** Directory of an installed package in the build's dependency tree. */
  readonly packageDirectory: (name: string) => Promise<string>;
  readonly sdkDirectory: string;
  /** Fails when an installed manifest disagrees with the locked resolution. */
  readonly checkLockedResolution?: (name: string, resolution: LockedResolution) => void | Promise<void>;
  /** Real workspaces require the recorded SDK declaration build; fixtures do not. */
  readonly requireDeclarationReceipt?: boolean;
}

interface PackageManifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly bin?: unknown;
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
}

const reservedNames = (value: unknown): readonly string[] =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : [];

const readManifest = async (directory: string): Promise<PackageManifest> =>
  (await Bun.file(join(directory, "package.json")).json()) as PackageManifest;

const manifestVersion = (directory: string, manifest: PackageManifest): string => {
  if (typeof manifest.version !== "string" || manifest.version === "")
    throw new Error(`Package at ${directory} has no version.`);
  return manifest.version;
};

/** Every string a package's `exports` map can target, including nested conditions. */
const exportTargets = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(exportTargets);
  return [];
};

/**
 * A package that ships only a compiled subtree can still export declarations from its
 * sources (Effect's `ui/html` type modules). Those files are part of the public surface,
 * so the payload carries exactly them rather than the whole source tree.
 */
const exportedSourceFiles = async (
  directory: string,
  subtree: string | undefined,
): Promise<ReadonlySet<string>> => {
  if (subtree === undefined) return new Set();
  const manifest = await readManifest(directory);
  const files = new Set<string>();
  for (const target of exportTargets((manifest as { exports?: unknown }).exports)) {
    const relative = target.replace(/^\.\//u, "");
    if (relative === "" || relative.startsWith(`${subtree}/`)) continue;
    if (await Bun.file(join(directory, relative)).exists()) files.add(relative);
  }
  return files;
};

const packageFiles = async (
  directory: string,
  spec: Parameters<typeof includesPackageFile>[0],
  installName: string,
): Promise<readonly AuthoringKitFile[]> => {
  const exported = await exportedSourceFiles(directory, spec.subtree);
  const glob = new Bun.Glob("**/*");
  const files: AuthoringKitFile[] = [];
  for await (const relativePath of glob.scan({ cwd: directory })) {
    const normalized = relativePath.replaceAll("\\", "/");
    if (!includesPackageFile(spec, normalized) && !exported.has(normalized)) continue;
    files.push({ path: `nm/${installName}/${normalized}`, source: join(directory, relativePath) });
  }
  return files;
};

const sdkFiles = (sdk: PackedSdk): readonly AuthoringKitFile[] =>
  sdk.files.map((file) => ({ path: `nm/@lando/sdk/${file.path}`, bytes: file.bytes }));

/**
 * Resolve the descriptor from the build's own dependency tree, then keep the payload
 * lazy: file listing, the vendored SDK tarball, and every package byte are produced
 * only when a project actually needs installing.
 */
export const planAuthoringKit = async (input: AuthoringKitPlanInput): Promise<AuthoringKitPlan> => {
  const specs = authoringKitPackageSpecs(input.target);
  const packages: Array<{ name: string; version: string }> = [];
  const directories = new Map<string, string>();
  const facts: KitManifestFacts[] = [];
  let typescriptBinNames: readonly string[] = [];
  for (const spec of specs) {
    const directory = await input.packageDirectory(spec.name);
    const manifest = await readManifest(directory);
    const version = manifestVersion(directory, manifest);
    const resolution = { name: typeof manifest.name === "string" ? manifest.name : spec.name, version };
    await input.checkLockedResolution?.(spec.name, resolution);
    directories.set(spec.name, directory);
    packages.push({ name: installDirectoryName(spec), version });
    facts.push({
      spec,
      manifestName: resolution.name,
      version,
      dependencies: reservedNames(manifest.dependencies),
      optionalDependencies: reservedNames(manifest.optionalDependencies),
    });
    if (spec.name === "@typescript/native") {
      typescriptBinNames = reservedNames(manifest.bin);
    }
  }
  validateKitClosure(facts, input.target);
  const versionOf = (name: string): string => {
    const found = packages.find((entry) => entry.name === name);
    if (found === undefined) throw new Error(`The authoring kit does not carry ${name}.`);
    return found.version;
  };
  const sdk = await packSdk(
    input.sdkDirectory,
    { effect: versionOf("effect"), semver: versionOf("semver") },
    { requireDeclarationReceipt: input.requireDeclarationReceipt === true },
  );
  // The SDK is a workspace package with no manifest in `node_modules`, so it joins the
  // install list from its own packed manifest.
  packages.push({ name: sdk.name, version: sdk.version });
  const descriptor: KitDescriptor = {
    schemaVersion: AUTHORING_KIT_SCHEMA_VERSION,
    target: input.target,
    digest: kitDigest({ target: input.target, sdkDigest: sdk.digest, packages }),
    sdkDigest: sdk.digest,
    packages,
    executables: typescriptPlatformExecutables(input.target, typescriptBinNames),
  };

  let pending: Promise<AuthoringKitPayload> | undefined;
  const payload = (): Promise<AuthoringKitPayload> => {
    pending ??= (async () => {
      const files = [...sdkFiles(sdk)];
      for (const spec of specs) {
        const directory = directories.get(spec.name);
        if (directory === undefined) throw new Error(`Missing authoring kit directory for ${spec.name}.`);
        files.push(...(await packageFiles(directory, spec, installDirectoryName(spec))));
      }
      files.push({
        path: `${KIT_VENDOR_DIRECTORY}/${sdkVendorFileName(sdk.digest)}`,
        bytes: sdk.tarball,
      });
      return { kind: "files", files };
    })();
    return pending;
  };

  return { descriptor, payload };
};
