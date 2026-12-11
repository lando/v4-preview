import { join } from "node:path";

import type { PluginAuthoringError } from "@lando/sdk/errors";

import { sdkVendorFileName } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import type { InstalledKit } from "./inspect.ts";
import { authoringError } from "./manifest.ts";
import { readTarballSdkIdentity } from "./sdk-package.ts";
import { foreignShimError } from "./shim.ts";

export interface KitDecision {
  /** Absent package directories to write; existing roots are never replaced. */
  readonly packages: readonly string[];
  readonly writeVendor: boolean;
  readonly writeShim: boolean;
  /** Nothing to write: every package, the archive, and the compiler shim already agree. */
  readonly warm: boolean;
}

export type KitDecisionResult =
  | { readonly ok: true; readonly decision: KitDecision }
  | { readonly ok: false; readonly error: PluginAuthoringError };

const refusedPathError = (pluginRoot: string, relativePath: string): PluginAuthoringError => {
  const name = relativePath.split("/").at(-1) ?? relativePath;
  const base = {
    pluginRoot,
    packageName: name,
    message: `${pluginRoot}/${relativePath} is a symbolic link or not a directory, so Lando will not read or write through it.`,
  };
  return relativePath === "vendor"
    ? authoringError({
        ...base,
        remediation: `Replace ${pluginRoot}/vendor with a real directory and rerun; Lando writes the SDK archive inside it.`,
      })
    : authoringError({
        ...base,
        remediation: `Replace ${pluginRoot}/${relativePath} with a real directory (or remove the link) and rerun so Lando installs its dependencies there.`,
      });
};

const mismatchError = (
  pluginRoot: string,
  pkg: { readonly name: string; readonly version: string },
  descriptor: KitDescriptor,
  installed: InstalledKit,
): PluginAuthoringError => {
  const state = installed.packages.get(pkg.name);
  const isSdk = pkg.name === "@lando/sdk";
  const actual = isSdk ? installed.installedSdkDigest : state?.version;
  return authoringError({
    pluginRoot,
    packageName: pkg.name,
    expected: isSdk ? descriptor.sdkDigest : pkg.version,
    ...(actual === undefined ? {} : { actual }),
    message: `node_modules/${pkg.name} in ${pluginRoot} is not the ${pkg.name} this Lando provides.`,
    remediation: `Use the Lando build that created ${pluginRoot}, or remove ${pluginRoot}/node_modules/${pkg.name} and rerun so Lando installs its own copy.`,
  });
};

/**
 * Decide what an install has to write. Only absent package roots are written: an existing
 * root that disagrees with this Lando is a failure, never a replacement.
 */
export const decideKitInstall = (input: {
  readonly pluginRoot: string;
  readonly descriptor: KitDescriptor;
  readonly installed: InstalledKit;
}): KitDecisionResult => {
  const { pluginRoot, descriptor, installed } = input;
  const refused = installed.refusedPaths[0];
  if (refused !== undefined) return { ok: false, error: refusedPathError(pluginRoot, refused) };
  if (installed.vendorLinked)
    return {
      ok: false,
      error: authoringError({
        pluginRoot,
        packageName: "@lando/sdk",
        message: `${pluginRoot}/vendor/${sdkVendorFileName(descriptor.sdkDigest)} is a symbolic link.`,
        remediation:
          "Replace the link with the archive Lando wrote, or remove it and rerun so Lando writes it again.",
      }),
    };
  const packages: string[] = [];
  for (const pkg of descriptor.packages) {
    const state = installed.packages.get(pkg.name);
    if (state === undefined || !state.present) {
      packages.push(pkg.name);
      continue;
    }
    const matches =
      pkg.name === "@lando/sdk"
        ? installed.installedSdkDigest === descriptor.sdkDigest
        : state.version === pkg.version;
    if (!matches) return { ok: false, error: mismatchError(pluginRoot, pkg, descriptor, installed) };
  }
  const writeVendor = !installed.vendorPresent;
  // An unusable foreign shim is refused before anything is materialized; a mode
  // repair and a first creation both mean work under the lock.
  if (installed.shim.kind === "foreign")
    return { ok: false, error: foreignShimError(pluginRoot, installed.shim) };
  const writeShim = installed.shim.kind === "create" || installed.shim.kind === "repair-mode";
  const warm = packages.length === 0 && !writeVendor && !writeShim;
  return { ok: true, decision: { packages, writeVendor, writeShim, warm } };
};

/**
 * A vendored archive is trusted only when its normalized contents reproduce the identity
 * its file name promises. The marker inside it is a claim, not proof.
 */
export const verifyVendorArchive = async (
  pluginRoot: string,
  descriptor: KitDescriptor,
): Promise<PluginAuthoringError | undefined> => {
  const path = join(pluginRoot, "vendor", sdkVendorFileName(descriptor.sdkDigest));
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let identity: string | undefined;
  try {
    identity = await readTarballSdkIdentity(bytes);
  } catch {
    return authoringError({
      pluginRoot,
      packageName: "@lando/sdk",
      expected: descriptor.sdkDigest,
      message: `The vendored SDK archive ${path} is not a readable archive, so Lando cannot verify the SDK it holds.`,
      remediation: `Restore ${path} from the Lando build that created this project, or remove it and rerun so Lando writes it again.`,
    });
  }
  if (identity === descriptor.sdkDigest) return undefined;
  return authoringError({
    pluginRoot,
    packageName: "@lando/sdk",
    expected: descriptor.sdkDigest,
    ...(identity === undefined ? {} : { actual: identity }),
    message: `The vendored SDK archive ${path} does not carry the identity its file name promises.`,
    remediation: `Restore ${path} from the Lando build that created this project, or remove it and rerun so Lando writes it again.`,
  });
};
