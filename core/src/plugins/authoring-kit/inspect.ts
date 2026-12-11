import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  KIT_BIN_DIRECTORY,
  KIT_VENDOR_DIRECTORY,
  sdkVendorFileName,
  typescriptShim,
  typescriptShimName,
} from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import { readInstalledSdkDigest } from "./sdk-package.ts";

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
  /** `node_modules/.bin/tsc`, which a package script names as `tsc`, is present and usable. */
  readonly shimPresent: boolean;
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
    join("node_modules", KIT_BIN_DIRECTORY),
  ]);
  for (const pkg of descriptor.packages) {
    const parent = dirname(join("node_modules", pkg.name)).replaceAll("\\", "/");
    if (parent !== "node_modules") parents.add(parent);
  }
  const refused = new Set<string>();
  for (const parent of parents) {
    const refusal = await parentRefusal(pluginRoot, parent);
    if (refusal !== undefined) refused.add(refusal);
  }
  const nodeModules = join(pluginRoot, "node_modules");

  const packages = new Map<string, InstalledKitPackage>();
  for (const pkg of descriptor.packages) {
    const relativePath = join("node_modules", pkg.name);
    const target = join(nodeModules, pkg.name);
    const entry = under(relativePath, refused) ? undefined : await lstatOrUndefined(target);
    if (entry === undefined || !entry.isDirectory()) {
      // A linked package root is refused, never read through and never reused.
      if (entry?.isSymbolicLink() === true) refused.add(relativePath);
      packages.set(pkg.name, { present: false });
      continue;
    }
    const version = await installedVersion(target);
    packages.set(pkg.name, { present: true, ...(version === undefined ? {} : { version }) });
  }

  const sdkRelative = join("node_modules", "@lando/sdk");
  const sdkEntry = under(sdkRelative, refused)
    ? undefined
    : await lstatOrUndefined(join(pluginRoot, sdkRelative));
  const installedSdkDigest =
    sdkEntry?.isDirectory() === true
      ? await readInstalledSdkDigest(join(pluginRoot, sdkRelative))
      : undefined;

  const vendorRelative = join(KIT_VENDOR_DIRECTORY, sdkVendorFileName(descriptor.sdkDigest));
  const vendorEntry = under(vendorRelative, refused)
    ? undefined
    : await lstatOrUndefined(join(pluginRoot, vendorRelative));

  const shimRelative = join("node_modules", KIT_BIN_DIRECTORY, typescriptShimName());
  const shimEntry = under(shimRelative, refused)
    ? undefined
    : await lstatOrUndefined(join(pluginRoot, shimRelative));
  const needsShim = typescriptShim({ executables: descriptor.executables }) !== undefined;
  // A package manager's symlink shim works; a regular file must still carry its mode.
  const shimPresent =
    !needsShim ||
    (shimEntry !== undefined &&
      (shimEntry.isSymbolicLink() || process.platform === "win32" || (shimEntry.mode & 0o111) !== 0));

  return {
    refusedPaths: [...refused].sort(),
    packages,
    vendorPresent: vendorEntry?.isFile() === true,
    vendorLinked: vendorEntry?.isSymbolicLink() === true,
    shimPresent,
    ...(installedSdkDigest === undefined ? {} : { installedSdkDigest }),
  };
};
