import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { hashExecutable, isRegularExecutableFile } from "./owned-executable";
import type { InstallBuild } from "./record";
import { isReparsePoint } from "./windows-file";

export const installWorkspace = (executable: string): string => join(dirname(executable), ".lando-install");

const suffix = () => (process.platform === "win32" ? ".exe" : "");
const id = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const lastBuildName = new RegExp(`^([0-9a-f]{64})(?:-${id})?(?:\\.exe)?$`, "u");
const stagedBuildName = new RegExp(`^[0-9a-f]{64}\\.stage-${id}(?:\\.exe)?$`, "u");

export const stagedBuildPath = (directory: string, digest: string) =>
  join(directory, `${digest}.stage-${randomUUID()}${suffix()}`);

export const backupBuildPath = (directory: string, digest: string, fresh: boolean) => {
  const primary = join(directory, `${digest}${suffix()}`);
  return fresh || lstatSync(primary, { throwIfNoEntry: false }) !== undefined
    ? join(directory, `${digest}-${randomUUID()}${suffix()}`)
    : primary;
};

export const workspaceEntries = (directory: string): readonly string[] | undefined => {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!stat.isDirectory() || (process.platform === "win32" && isReparsePoint(directory))) {
    throw new Error(`${directory} is not an ordinary directory.`);
  }
  const entries = readdirSync(directory);
  if (entries.length > 0 && process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) {
    throw new Error(`${directory} must have mode 0700.`);
  }
  return entries;
};

export const previousBuild = (directory: string, builds: readonly InstallBuild[]) => {
  const files = workspaceEntries(directory);
  if (files === undefined) return undefined;
  for (const build of builds) {
    for (const name of files) {
      if (lastBuildName.exec(name)?.[1] !== build.sha256) continue;
      const path = join(directory, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (
        stat !== undefined &&
        stat.size === build.size &&
        isRegularExecutableFile(path, stat) &&
        hashExecutable(path, stat) === build.sha256
      ) {
        return { path, build };
      }
    }
  }
  return undefined;
};

export const pruneInstallWorkspace = async (
  directory: string,
  keep: ReadonlySet<string>,
  busy: "keep" | "fail" = "keep",
): Promise<void> => {
  for (const name of workspaceEntries(directory) ?? []) {
    const digest = lastBuildName.exec(name)?.[1];
    if (digest === undefined ? !stagedBuildName.test(name) : keep.has(digest)) continue;
    const path = join(directory, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !isRegularExecutableFile(path, stat)) continue;
    if (digest !== undefined && hashExecutable(path, stat) !== digest) continue;
    try {
      await unlink(path);
    } catch (cause) {
      if (
        !isErrnoCode(cause, "ENOENT") &&
        !(
          busy === "keep" &&
          process.platform === "win32" &&
          ["EACCES", "EBUSY", "EPERM"].some((code) => isErrnoCode(cause, code))
        )
      )
        throw cause;
    }
  }
};
