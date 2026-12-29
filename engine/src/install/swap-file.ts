import { lstatSync } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import { applyFileAccess, readFileAccess } from "@lando/state-store/replaced-access";
import { Effect, Result } from "effect";
import { compensateFailure } from "../lifecycle/failure-compensation";
import { UpdateLaunchProbeError, UpdatePermissionError } from "../update/errors";
import { probeExecutable } from "./launch-probe";
import {
  InstallOwnershipError,
  type OwnedExecutable,
  hashExecutable,
  inspectInstallDestination,
  installOwnershipError,
  isRegularExecutableFile,
  sameExecutableFile,
} from "./owned-executable";
import { backupBuildPath, pruneInstallWorkspace, stagedBuildPath } from "./previous-builds";
import { type InstallBuild, type InstallRecord, restoreInstallRecord, writeInstallRecord } from "./record";
import { isWindowsFileInUse, moveWindowsFile, replaceWindowsFile } from "./windows-file";

const stageExecutable = async (stage: string, bytes: Uint8Array, live?: string) => {
  const access = live === undefined ? undefined : await readFileAccess(live);
  const handle = await open(stage, "wx", 0o700);
  try {
    await handle.writeFile(bytes);
    if (access !== undefined) await applyFileAccess(handle, stage, access);
    else if (process.platform !== "win32") await handle.chmod(0o755);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const hardlinkUnsupported = (cause: unknown) =>
  ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV"].some((code) => isErrnoCode(cause, code));

const publishExecutable = async (stage: string, live: string) => {
  if (process.platform === "win32") {
    await moveWindowsFile(stage, live);
    return;
  }
  try {
    await link(stage, live);
  } catch (cause) {
    if (!hardlinkUnsupported(cause) || lstatSync(live, { throwIfNoEntry: false }) !== undefined) throw cause;
    // Plain rename cannot make the absence check atomic on a filesystem without hard links.
    await rename(stage, live);
  }
};

interface SwapPaths {
  readonly stage: string;
  readonly live: string;
  readonly backup: string;
}

const swapExecutableFile = async (
  { live, stage, backup }: SwapPaths,
  previous: InstallBuild,
  beforeSwap: () => void,
) => {
  if (process.platform === "win32") {
    await replaceWindowsFile(live, stage, backup, beforeSwap);
    return;
  }
  beforeSwap();
  try {
    await link(live, backup);
  } catch (cause) {
    if (!hardlinkUnsupported(cause)) throw cause;
    const copyStage = stagedBuildPath(dirname(backup), previous.sha256);
    try {
      await stageExecutable(copyStage, await Bun.file(live).bytes(), live);
      beforeSwap();
      if (lstatSync(backup, { throwIfNoEntry: false }) !== undefined) {
        throw new Error(`The Lando backup path ${backup} is already occupied.`);
      }
      await rename(copyStage, backup);
    } catch (error) {
      await unlink(copyStage).catch(() => undefined);
      throw error;
    }
  }
  await syncDirectory(dirname(backup));
  beforeSwap();
  await rename(stage, live);
  await syncDirectory(dirname(live));
  await syncDirectory(dirname(stage));
};

const restoreExecutableFile = async (
  { live, stage, backup }: SwapPaths,
  build: InstallBuild,
  failed: OwnedExecutable,
) => {
  const stat = lstatSync(backup);
  if (
    !isRegularExecutableFile(backup, stat) ||
    stat.size !== build.size ||
    hashExecutable(backup, stat) !== build.sha256
  ) {
    throw new Error(`The previous build at ${backup} is not intact.`);
  }
  if (process.platform === "win32") {
    const failedStage = stagedBuildPath(dirname(stage), failed.build.sha256);
    await stageExecutable(stage, await Bun.file(backup).bytes(), backup);
    await replaceWindowsFile(live, stage, failedStage, () => {
      const current = lstatSync(live, { throwIfNoEntry: false });
      if (current === undefined || !sameExecutableFile(current, failed.stat)) {
        throw new Error(`${live} changed during rollback.`);
      }
    });
    try {
      await unlink(failedStage);
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT")) throw cause;
    }
  } else {
    await rename(backup, live);
    await syncDirectory(dirname(live));
    await syncDirectory(dirname(backup));
  }
};

export const replacementError = (path: string, message: string, cause?: unknown) =>
  new UpdatePermissionError({
    path,
    message,
    remediation: isWindowsFileInUse(cause)
      ? "Wait for a virus scan to finish, or close the program using the file, then retry."
      : `Check ownership and write permissions for ${dirname(path)}, then retry. Lando does not elevate privileges to replace the executable.`,
    cause,
  });

interface PublicationTarget {
  readonly recordFile: string;
  readonly platform: string;
  readonly arch: string;
  readonly path: string;
  readonly directory: string;
  readonly live: OwnedExecutable | undefined;
  readonly record: InstallRecord | undefined;
  readonly retained: InstallBuild | undefined;
}

export const commitExecutable = Effect.fn("Install.commitExecutable")(function* (
  target: PublicationTarget,
  candidate: InstallBuild,
  bytes: Uint8Array,
) {
  const { recordFile, platform, arch, path, directory, live, record, retained } = target;
  const stage = stagedBuildPath(directory, candidate.sha256);
  const platformId = `${platform}-${arch}`;
  yield* Effect.acquireUseRelease(
    Effect.succeed(stage),
    () =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => stageExecutable(stage, bytes, live?.path),
          catch: (cause) => replacementError(path, "Cannot stage the Lando executable.", cause),
        });
        yield* probeExecutable(stage, candidate.version, platformId);

        const builds: [InstallBuild, ...InstallBuild[]] = [candidate];
        for (const build of [live?.build, retained]) {
          if (build !== undefined && !builds.some(({ sha256 }) => sha256 === build.sha256))
            builds.push(build);
        }
        const nextRecord = {
          version: 1,
          data: { executable: { path, builds }, shellProfiles: record?.data.shellProfiles ?? [] },
        } as const;
        yield* writeInstallRecord(recordFile, nextRecord);
        const backup = yield* Effect.try({
          try: () =>
            live === undefined
              ? undefined
              : backupBuildPath(directory, live.build.sha256, platform === "win32"),
          catch: (cause) =>
            replacementError(path, "Cannot select a name for the previous Lando build.", cause),
        });
        const location = { recordFile, platform, destination: path };
        const publication = Effect.tryPromise({
          try: () =>
            backup === undefined || live === undefined
              ? publishExecutable(stage, path)
              : swapExecutableFile({ stage, live: path, backup }, live.build, () => {
                  const current = inspectInstallDestination(location, record);
                  if (Result.isFailure(current)) throw current.failure;
                  if (current.success === undefined || !sameExecutableFile(live.stat, current.success.stat)) {
                    throw installOwnershipError(
                      recordFile,
                      "digest-mismatch",
                      `${path} changed during replacement.`,
                      path,
                    );
                  }
                }),
          catch: (cause) =>
            cause instanceof InstallOwnershipError
              ? cause
              : replacementError(path, `Cannot publish the Lando executable: ${causeMessage(cause)}`, cause),
        });
        if (live === undefined) {
          yield* compensateFailure(publication, restoreInstallRecord(recordFile, record));
          yield* Effect.tryPromise({
            try: () => syncDirectory(dirname(path)),
            catch: (cause) => replacementError(path, "Cannot sync the published Lando executable.", cause),
          });
        } else {
          yield* publication;
        }
        yield* probeExecutable(path, candidate.version, platformId).pipe(
          Effect.catch((error) =>
            Effect.tryPromise({
              try: async () => {
                const current = inspectInstallDestination(location, nextRecord);
                if (Result.isFailure(current)) throw current.failure;
                if (current.success?.build.sha256 !== candidate.sha256) return;
                if (backup !== undefined && live !== undefined) {
                  await restoreExecutableFile({ live: path, stage, backup }, live.build, current.success);
                } else {
                  await unlink(path);
                }
              },
              catch: (cause) =>
                new UpdateLaunchProbeError({ ...error, rollbackFailure: causeMessage(cause) }),
            }).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
        const keep = live?.build.sha256 ?? retained?.sha256;
        yield* Effect.tryPromise({
          try: () =>
            pruneInstallWorkspace(
              directory,
              new Set(keep === undefined || keep === candidate.sha256 ? [] : [keep]),
            ),
          catch: (cause) => cause,
        }).pipe(Effect.ignore);
      }),
    () => Effect.tryPromise({ try: () => unlink(stage), catch: (cause) => cause }).pipe(Effect.ignore),
  );
}, Effect.uninterruptible);
