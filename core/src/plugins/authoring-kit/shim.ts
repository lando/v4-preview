import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PluginAuthoringError } from "@lando/sdk/errors";
import { KIT_BIN_DIRECTORY, typescriptShim, typescriptShimName } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import { authoringError } from "./manifest.ts";

export interface ShimTarget {
  readonly path: string;
  readonly body: string;
}

/**
 * What is at the compiler shim's path: nothing to write, our own body with a lost mode, a
 * package manager's link, or something Lando must never replace.
 */
export type ShimDisposition =
  | { readonly kind: "not-needed" }
  | { readonly kind: "create" }
  | { readonly kind: "ready" }
  | { readonly kind: "repair-mode"; readonly path: string }
  | { readonly kind: "foreign"; readonly path: string };

export const typescriptShimTarget = (
  nodeModules: string,
  descriptor: KitDescriptor,
): ShimTarget | undefined => {
  const body = typescriptShim({ executables: descriptor.executables });
  return body === undefined
    ? undefined
    : { path: join(nodeModules, KIT_BIN_DIRECTORY, typescriptShimName()), body };
};

export const foreignShimError = (
  pluginRoot: string,
  disposition: { readonly path: string },
): PluginAuthoringError =>
  authoringError({
    pluginRoot,
    packageName: basename(disposition.path),
    message: `${disposition.path} exists and is not the compiler shim Lando writes, so \`tsc\` would not run.`,
    remediation: `Remove ${disposition.path} and rerun; Lando never replaces a file it did not write.`,
  });

/** One decision shared by inspection and installation, so the two can never disagree. */
export const shimDisposition = async (target: ShimTarget | undefined): Promise<ShimDisposition> => {
  if (target === undefined) return { kind: "not-needed" };
  const info = await lstat(target.path).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (info === undefined) return { kind: "create" };
  // A package manager's shim is a link, and its target may only appear once the compiler is
  // installed, so a link is always left alone.
  if (info.isSymbolicLink()) return { kind: "ready" };
  if (!info.isFile()) return { kind: "foreign", path: target.path };
  // Anything the platform would already run stays exactly as it is, without reading it: a
  // Windows `.cmd` file, or a POSIX file with any executable bit, whoever wrote it.
  if (process.platform === "win32" || (info.mode & 0o111) !== 0) return { kind: "ready" };
  // Only a POSIX file Lando could not run is compared, to repair our own lost mode.
  const body = await readFile(target.path, "utf8");
  return body === target.body
    ? { kind: "repair-mode", path: target.path }
    : { kind: "foreign", path: target.path };
};
