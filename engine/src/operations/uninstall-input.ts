import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ManagedRuntimeDirSeams } from "@lando/container-runtime/podman/managed-runtime-base";
import {
  type ColdConfigSnapshot,
  type LandoPaths,
  makeLandoPaths,
  normalizeHostPlatform,
} from "@lando/paths";
import { Effect, Result } from "effect";
import { defaultShellProfilePath } from "../host/shell-profile";
import { decodeInstallRecord } from "../install/record";
import type { UninstallOptions } from "./uninstall";

export type LocatedUninstall = UninstallOptions & { readonly paths: LandoPaths };

export const uninstallPaths = (options: UninstallOptions, coldConfig?: ColdConfigSnapshot) =>
  makeLandoPaths({ ...options, coldConfig }, ["userDataRoot", "userCacheRoot"]);

export const uninstallFallbackPaths = (options: UninstallOptions) =>
  makeLandoPaths({ ...options, sources: { user: false, env: true } }, ["userDataRoot"]);

export const runtimeBaseSeams = (options: UninstallOptions): ManagedRuntimeDirSeams => ({
  ...(options.runtimeDirSeams ?? {}),
  env: options.env ?? process.env,
  providerId: "lando",
});

export const defaultReadText = (path: string): string => readFileSync(path, "utf8");

export const canonicalRoot = (root: string): string => {
  try {
    return realpathSync(root);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return resolve(root);
  }
};

/** Whether a shellenv block's data root is `userDataRoot`, through links. */
export const ownsShellenvRoot =
  (userDataRoot: string) =>
  (root: string): boolean =>
    canonicalRoot(root) === canonicalRoot(userDataRoot);

export const tryReadText = (path: string, readText: (path: string) => string): string | undefined => {
  try {
    return readText(path);
  } catch {
    return undefined;
  }
};

export const uninstallShellProfiles = (options: LocatedUninstall): ReadonlyArray<string> => {
  const recordFile = options.paths.installRecordFile;
  const text = tryReadText(recordFile, defaultReadText);
  const record =
    text === undefined ? undefined : Effect.runSync(Effect.result(decodeInstallRecord(text, recordFile)));
  return [
    ...new Set([
      ...(normalizeHostPlatform() === "win32" && options.shellProfilePath === undefined
        ? []
        : [options.shellProfilePath ?? defaultShellProfilePath(process.env, options.exists ?? existsSync)]),
      ...(record !== undefined && Result.isSuccess(record)
        ? record.success.data.shellProfiles.map((profile) => profile.path)
        : []),
    ]),
  ];
};
