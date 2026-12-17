import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { KIT_BIN_DIRECTORY, KIT_VENDOR_DIRECTORY, sdkVendorFileName, typescriptShimName } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import { publishExclusive } from "./exclusive.ts";
import type { AuthoringKitFile, AuthoringKitPayload } from "./plan.ts";
import { foreignShimError, shimDisposition, typescriptShimTarget } from "./shim.ts";
import { stageWorkspaceFiles } from "./stage-workspace-files.ts";

const STAGE_PREFIX = ".lando-plugin-authoring.stage-";
const STAGE_PATTERN = /^\.lando-plugin-authoring\.stage-\d+-[0-9a-f-]{36}$/u;

const exists = async (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
      throw cause;
    },
  );

const writeStagedFile = async (staging: string, file: AuthoringKitFile): Promise<void> => {
  const target = join(staging, file.path);
  await mkdir(dirname(target), { recursive: true });
  if (file.source !== undefined) {
    await copyFile(file.source, target);
    return;
  }
  await writeFile(target, file.bytes ?? new Uint8Array());
};

const stagePayload = async (staging: string, payload: AuthoringKitPayload): Promise<void> => {
  await mkdir(staging, { recursive: true });
  if (payload.kind === "archive") {
    await new Bun.Archive(payload.bytes).extract(staging);
    return;
  }
  await stageWorkspaceFiles(payload.files, (file) => writeStagedFile(staging, file));
};

const executablePathsFor = (descriptor: KitDescriptor, name: string): readonly string[] =>
  descriptor.executables
    .filter((path) => path.startsWith(`nm/${name}/`))
    .map((path) => path.slice(`nm/${name}/`.length));

/**
 * Native compiler binaries are extracted owner-readable only. The mode is restored inside
 * the staged tree, before the package is published, so a crash can never leave a renamed
 * package without an executable compiler.
 */
const restoreStagedExecutables = async (
  descriptor: KitDescriptor,
  name: string,
  staged: string,
): Promise<void> => {
  if (process.platform === "win32") return;
  for (const relative of executablePathsFor(descriptor, name)) {
    await chmod(join(staged, relative), 0o755).catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
      throw cause;
    });
  }
};

/** Only directories this process could have created are removed after an interruption. */
const removeInterruptedStaging = async (directory: string): Promise<void> => {
  const entries = await readdir(directory).catch(() => []);
  for (const entry of entries) {
    if (!STAGE_PATTERN.test(entry)) continue;
    const path = join(directory, entry);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() === true) await rm(path, { recursive: true, force: true });
  }
};

/**
 * Publish the compiler shim from the same disposition inspection uses, re-read under the
 * lock: an absent shim is created exclusively, our own body only has its mode restored, and
 * anything else is refused rather than left in place as an unusable `tsc`.
 */
const publishTypescriptShim = async (
  pluginRoot: string,
  descriptor: KitDescriptor,
  staging: string,
): Promise<void> => {
  const nodeModules = join(pluginRoot, "node_modules");
  const target = typescriptShimTarget(nodeModules, descriptor);
  const disposition = await shimDisposition(target);
  if (target === undefined || disposition.kind === "not-needed" || disposition.kind === "ready") return;
  if (disposition.kind === "foreign") throw foreignShimError(pluginRoot, disposition);
  if (disposition.kind === "repair-mode") {
    // The bytes are the ones Lando wrote; only the executable mode was lost.
    await chmod(disposition.path, 0o755);
    return;
  }
  const staged = join(staging, KIT_BIN_DIRECTORY, typescriptShimName());
  await mkdir(dirname(staged), { recursive: true });
  await writeFile(staged, target.body);
  if (process.platform !== "win32") await chmod(staged, 0o755);
  await mkdir(dirname(target.path), { recursive: true });
  await publishExclusive(staged, target.path);
};

/** The archive is staged inside `vendor`, so publishing it never crosses a filesystem. */
const stageVendor = async (
  payload: AuthoringKitPayload,
  vendorStaging: string,
  name: string,
): Promise<string> => {
  await mkdir(vendorStaging, { recursive: true });
  const staged = join(vendorStaging, name);
  if (payload.kind === "files") {
    const file = payload.files.find((candidate) => candidate.path === `${KIT_VENDOR_DIRECTORY}/${name}`);
    if (file?.bytes === undefined)
      throw new Error(`The authoring kit payload has no ${KIT_VENDOR_DIRECTORY}/${name}.`);
    await writeFile(staged, file.bytes);
    return staged;
  }
  await new Bun.Archive(payload.bytes).extract(vendorStaging, { glob: `${KIT_VENDOR_DIRECTORY}/**` });
  await rename(join(vendorStaging, KIT_VENDOR_DIRECTORY, name), staged);
  return staged;
};

export interface AuthoringKitInstallInput {
  readonly pluginRoot: string;
  readonly descriptor: KitDescriptor;
  readonly payload: AuthoringKitPayload;
  /** Absent package directories to write; an existing root is never replaced. */
  readonly packages: readonly string[];
  readonly writeVendor: boolean;
  readonly writeShim: boolean;
}

/**
 * Stage the payload beside `node_modules`, then move each absent package into place with a
 * rename: a reader never sees a half-written package, an interrupted run leaves only a
 * staging directory the next run removes, and an existing root is never replaced.
 *
 * The caller runs this uninterrupted, so the advisory lock cannot be released while these
 * writes are still in flight.
 */
export const installAuthoringKit = async (input: AuthoringKitInstallInput): Promise<void> => {
  const nodeModules = join(input.pluginRoot, "node_modules");
  await mkdir(nodeModules, { recursive: true });
  await removeInterruptedStaging(nodeModules);
  const vendor = join(input.pluginRoot, KIT_VENDOR_DIRECTORY);
  if (input.writeVendor) {
    await mkdir(vendor, { recursive: true });
    await removeInterruptedStaging(vendor);
  }
  const staging = join(nodeModules, `${STAGE_PREFIX}${process.pid}-${randomUUID()}`);
  const vendorStaging = join(vendor, `${STAGE_PREFIX}${process.pid}-${randomUUID()}`);
  try {
    await stagePayload(staging, input.payload);
    for (const name of input.packages) {
      const target = join(nodeModules, name);
      if (await exists(target))
        throw new Error(`Refusing to replace ${target}: it appeared while the authoring kit was installing.`);
      const staged = join(staging, "nm", name);
      await restoreStagedExecutables(input.descriptor, name, staged);
      await mkdir(dirname(target), { recursive: true });
      await rename(staged, target);
    }
    if (input.writeVendor) {
      const name = sdkVendorFileName(input.descriptor.sdkDigest);
      const staged = await stageVendor(input.payload, vendorStaging, name);
      await publishExclusive(staged, join(vendor, name));
    }
    if (input.writeShim) await publishTypescriptShim(input.pluginRoot, input.descriptor, staging);
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(vendorStaging, { recursive: true, force: true });
  }
};
