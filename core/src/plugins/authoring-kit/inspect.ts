import { lstat } from "node:fs/promises";
import { join, posix } from "node:path";

import { KIT_BIN_DIRECTORY, KIT_VENDOR_DIRECTORY, sdkVendorFileName, typescriptShimName } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import { readInstalledSdkDigest } from "./sdk-package.ts";
import { type ShimDisposition, shimDisposition, typescriptShimTarget } from "./shim.ts";

export interface InstalledKitPackage {
  readonly present: boolean;
  readonly version?: string;
}

export interface InstalledKit {
  /**
   * Existing paths Lando may have to write inside, but which are symbolic links or not
   * directories. Nothing beneath them is read or written.
   */
  readonly refusedPaths: readonly string[];
  readonly packages: ReadonlyMap<string, InstalledKitPackage>;
  readonly vendorPresent: boolean;
  readonly vendorLinked: boolean;
  /** What sits at `node_modules/.bin/tsc`, which a package script names as `tsc`. */
  readonly shim: ShimDisposition;
  /** Identity marker inside `node_modules/@lando/sdk`, when that package is present. */
  readonly installedSdkDigest?: string;
}

const lstatOrUndefined = (path: string) =>
  lstat(path).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });

const installedVersion = async (directory: string): Promise<string | undefined> => {
  const manifest = await Bun.file(join(directory, "package.json"))
    .json()
    .catch(() => undefined);
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const version = (manifest as { version?: unknown }).version;
  return typeof version === "string" ? version : undefined;
};

/** A parent Lando will write inside must be a real directory, never a link elsewhere. */
const parentRefusal = async (pluginRoot: string, relativePath: string): Promise<string | undefined> => {
  const entry = await lstatOrUndefined(join(pluginRoot, relativePath));
  if (entry === undefined) return undefined;
  return entry.isDirectory() ? undefined : relativePath;
};

const under = (relativePath: string, parents: ReadonlySet<string>): boolean =>
  [...parents].some((parent) => relativePath === parent || relativePath.startsWith(`${parent}/`));

/**
 * Cheap presence check for the warm path: directory stats plus the SDK identity marker.
 * Archive bytes are read by the caller, never here, and a refused parent ends every read
 * beneath it so nothing outside the project is touched.
 */
export const inspectInstalledKit = async (
  pluginRoot: string,
  descriptor: KitDescriptor,
): Promise<InstalledKit> => {
  const parents = new Set<string>([
    "node_modules",
    KIT_VENDOR_DIRECTORY,
    posix.join("node_modules", KIT_BIN_DIRECTORY),
  ]);
  for (const pkg of descriptor.packages) {
    const parent = posix.dirname(posix.join("node_modules", pkg.name));
    if (parent !== "node_modules") parents.add(parent);
  }
  const refused = new Set<string>();
  for (const parent of parents) {
    if (under(parent, refused)) continue;
    const refusal = await parentRefusal(pluginRoot, parent);
    if (refusal !== undefined) refused.add(refusal);
  }
  const nodeModules = join(pluginRoot, "node_modules");

  const packages = new Map<string, InstalledKitPackage>();
  for (const pkg of descriptor.packages) {
    const relativePath = posix.join("node_modules", pkg.name);
    const target = join(nodeModules, pkg.name);
    const entry = under(relativePath, refused) ? undefined : await lstatOrUndefined(target);
    if (entry === undefined || !entry.isDirectory()) {
      if (entry !== undefined) refused.add(relativePath);
      packages.set(pkg.name, { present: false });
      continue;
    }
    const version = await installedVersion(target);
    packages.set(pkg.name, { present: true, ...(version === undefined ? {} : { version }) });
  }

  const sdkRelative = "node_modules/@lando/sdk";
  const sdkEntry = under(sdkRelative, refused)
    ? undefined
    : await lstatOrUndefined(join(pluginRoot, sdkRelative));
  const installedSdkDigest =
    sdkEntry?.isDirectory() === true
      ? await readInstalledSdkDigest(join(pluginRoot, sdkRelative))
      : undefined;

  const vendorRelative = posix.join(KIT_VENDOR_DIRECTORY, sdkVendorFileName(descriptor.sdkDigest));
  const vendorEntry = under(vendorRelative, refused)
    ? undefined
    : await lstatOrUndefined(join(pluginRoot, vendorRelative));

  const shimRelative = posix.join("node_modules", KIT_BIN_DIRECTORY, typescriptShimName());
  // A refused `.bin` is reported by the parent check; never read through it.
  const shim = under(shimRelative, refused)
    ? ({ kind: "create" } as const)
    : await shimDisposition(typescriptShimTarget(nodeModules, descriptor));

  return {
    refusedPaths: [...refused].sort(),
    packages,
    vendorPresent: vendorEntry?.isFile() === true,
    vendorLinked: vendorEntry?.isSymbolicLink() === true,
    shim,
    ...(installedSdkDigest === undefined ? {} : { installedSdkDigest }),
  };
};
