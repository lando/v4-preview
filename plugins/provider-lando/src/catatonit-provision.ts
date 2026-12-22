import { chmod, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { readManagedBundleMarker } from "@lando/container-runtime/podman/managed-status-io";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";

import { isUsableManagedCatatonit, verifyManagedCatatonitNotices } from "./catatonit-installation.ts";
import {
  type CatatonitPackage,
  catatonitPackageForArch,
  managedCatatonitPath,
  runtimeRecipeIncludesNativeInitHelper,
} from "./catatonit-pins.ts";

const provisionError = (message: string, cause?: unknown) =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message,
    remediation:
      "Run `lando setup` to install the current Lando managed runtime with its bundled native init helper, then retry.",
    ...(cause === undefined ? {} : { cause }),
  });

export interface EnsureManagedCatatonitOptions {
  readonly runtimeBinDir: string;
  readonly arch?: string;
  readonly package?: CatatonitPackage;
}

export const ensureManagedCatatonit = Effect.fn("ProviderLando.ensureManagedCatatonit")(function* (
  options: EnsureManagedCatatonitOptions,
): Effect.fn.Return<void, ProviderUnavailableError> {
  const arch = options.arch ?? process.arch;
  const pkg = options.package ?? catatonitPackageForArch(arch);
  if ((arch !== "x64" && arch !== "arm64") || pkg === undefined)
    return yield* Effect.fail(provisionError(`No pinned static catatonit for ${arch}.`));
  if (pkg.elfMachine !== (arch === "x64" ? 62 : 183)) {
    return yield* Effect.fail(provisionError(`Pinned catatonit architecture does not match ${arch}.`));
  }
  const path = managedCatatonitPath(options.runtimeBinDir);

  yield* Effect.tryPromise({
    try: async () => {
      if (!isAbsolute(options.runtimeBinDir))
        throw provisionError("Managed catatonit requires an absolute runtime bin directory.");
      const missingMarkerMessage = "Managed runtime installation marker is missing.";
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(options.runtimeBinDir);
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT")) throw provisionError(missingMarkerMessage);
        throw cause;
      }
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (process.getuid !== undefined && info.uid !== process.getuid())
      ) {
        throw provisionError("Managed runtime bin directory must be owner-controlled and not symlinked.");
      }
      // Caller holds the parent launch/setup lock; re-read the on-disk marker here.
      const installedVersion = await readManagedBundleMarker(options.runtimeBinDir);
      if (installedVersion === undefined) throw provisionError(missingMarkerMessage);
      if (!runtimeRecipeIncludesNativeInitHelper(installedVersion)) {
        throw provisionError(`Managed runtime ${installedVersion} predates the bundled native init helper.`);
      }
      if ((info.mode & 0o022) !== 0) await chmod(options.runtimeBinDir, info.mode & 0o755);
      if (!(await isUsableManagedCatatonit(path, pkg))) {
        throw provisionError(`Managed runtime ${installedVersion} is missing a verified native init helper.`);
      }
      if (!(await verifyManagedCatatonitNotices(options.runtimeBinDir, pkg))) {
        throw provisionError(
          `Managed runtime ${installedVersion} is missing verified native init license notices.`,
        );
      }
    },
    catch: (cause) =>
      cause instanceof ProviderUnavailableError
        ? cause
        : provisionError("Cannot verify the managed native init installation.", cause),
  });
});
