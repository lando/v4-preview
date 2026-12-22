import { chmod, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";

import {
  isUsableManagedCatatonit,
  readInstalledRuntimeVersion,
  verifyManagedCatatonitNotices,
} from "./catatonit-installation.ts";
import { DebianArchiveError } from "./catatonit-payload.ts";
import {
  CATATONIT_MANIFEST,
  type CatatonitPackage,
  managedCatatonitPath,
  runtimeRecipeIncludesNativeInitHelper,
} from "./catatonit-pins.ts";

export { isUsableManagedCatatonit, verifyManagedCatatonitNotices } from "./catatonit-installation.ts";
export { verifyStaticCatatonit } from "./catatonit-payload.ts";
export {
  CATATONIT_MANIFEST,
  type CatatonitPackage,
  catatonitPackageForArch,
  managedCatatonitNoticesDir,
  managedCatatonitPath,
  runtimeInstalledVersionPath,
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

/**
 * Verify the native init helper shipped inside the installed runtime bundle.
 * The helper is part of the bundle payload and is never downloaded on its
 * own: a pre-helper runtime (0.1.7 and older) or a damaged helper-bearing
 * installation fails setup-required so `lando setup` replaces the bundle.
 */
export const ensureManagedCatatonit = Effect.fn("ProviderLando.ensureManagedCatatonit")(function* (
  options: EnsureManagedCatatonitOptions,
): Effect.fn.Return<void, ProviderUnavailableError> {
  const arch = options.arch ?? process.arch;
  if (arch !== "x64" && arch !== "arm64")
    return yield* Effect.fail(provisionError(`No pinned static catatonit for ${arch}.`));
  const pkg = options.package ?? CATATONIT_MANIFEST.packages[arch];
  if (pkg.elfMachine !== (arch === "x64" ? 62 : 183)) {
    return yield* Effect.fail(provisionError(`Pinned catatonit architecture does not match ${arch}.`));
  }
  const path = managedCatatonitPath(options.runtimeBinDir);

  yield* Effect.tryPromise({
    try: async () => {
      if (!isAbsolute(options.runtimeBinDir))
        throw new DebianArchiveError("Managed catatonit requires an absolute runtime bin directory.");
      const missingMarkerMessage =
        "Managed runtime installation marker is missing; native init cannot guess a helper source. Run `lando setup` to install the current managed runtime.";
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
        throw new DebianArchiveError(
          "Managed runtime bin directory must be owner-controlled and not symlinked.",
        );
      }
      // Caller holds the parent launch/setup lock; re-read the on-disk marker here.
      const installedVersion = await readInstalledRuntimeVersion(options.runtimeBinDir);
      if (installedVersion === undefined) throw provisionError(missingMarkerMessage);
      if (!runtimeRecipeIncludesNativeInitHelper(installedVersion)) {
        throw provisionError(
          `Managed runtime ${installedVersion} predates the bundled native init helper; run \`lando setup\` to upgrade the managed runtime, then retry.`,
        );
      }
      if ((info.mode & 0o022) !== 0) await chmod(options.runtimeBinDir, info.mode & 0o755);
      if (!(await isUsableManagedCatatonit(path, pkg))) {
        throw provisionError(
          `The helper-bearing runtime ${installedVersion} is missing a verified native init helper; run \`lando setup\` to reinstall the managed runtime, then retry.`,
        );
      }
      if (!(await verifyManagedCatatonitNotices(options.runtimeBinDir, pkg))) {
        throw provisionError(
          `The helper-bearing runtime ${installedVersion} is missing verified native init license notices; run \`lando setup\` to reinstall the managed runtime, then retry.`,
        );
      }
    },
    catch: (cause) =>
      cause instanceof ProviderUnavailableError
        ? cause
        : provisionError("Cannot verify the managed native init installation.", cause),
  });
});
