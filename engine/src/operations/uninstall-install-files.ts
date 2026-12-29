import { lstatSync, realpathSync } from "node:fs";
import { link, mkdir, open, rm, rmdir, unlink } from "node:fs/promises";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import type { HostPlatform, UninstallStepResult } from "@lando/sdk/schema";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { applyFileAccess } from "@lando/state-store/replaced-access";
import { Effect, Result } from "effect";
import {
  type OwnedExecutable,
  inspectInstallDestination,
  sameExecutableFile,
  sameExecutablePath,
} from "../install/owned-executable";
import {
  installWorkspace,
  pruneInstallWorkspace,
  stagedBuildPath,
  workspaceEntries,
} from "../install/previous-builds";
import { readInstallRecord } from "../install/record";
import type { UninstallPlanStep } from "./uninstall";
import { installedBinaryStep } from "./uninstall-plan-steps";

interface InstallRemoval {
  readonly binaryStep: UninstallPlanStep;
  readonly recordStep: Extract<UninstallPlanStep, { readonly status: "owned" }>;
  readonly platform: HostPlatform;
  readonly removeFile: (path: string) => Promise<void>;
  readonly signal: AbortSignal;
  readonly purgedDataRoot?: string;
}

interface StagedExecutable {
  readonly path: string;
  readonly restore: () => void | Promise<void>;
  readonly finish: () => string | undefined | Promise<string | undefined>;
}

const removeEmptyWorkspace = async (directory: string): Promise<void> => {
  try {
    await rmdir(directory);
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTEMPTY")) throw cause;
  }
};

const verifyUninstallExecutable = (owned: OwnedExecutable) => {
  const stat = lstatSync(owned.path, { throwIfNoEntry: false });
  if (stat === undefined || !sameExecutableFile(stat, owned.stat)) {
    throw new Error(`The executable at ${owned.path} changed during uninstall.`);
  }
  return stat;
};

const stageExecutable = async (
  owned: OwnedExecutable,
  workspace: string,
  { removeFile, purgedDataRoot }: Pick<InstallRemoval, "removeFile" | "purgedDataRoot">,
): Promise<StagedExecutable> => {
  const stat = verifyUninstallExecutable(owned);
  if (process.platform !== "win32") {
    // An open inode gives rollback bytes without a second name that could outlive a killed purge.
    const handle = await open(owned.path, "r");
    const restore = async () => {
      const current = lstatSync(owned.path, { throwIfNoEntry: false });
      if (current !== undefined && sameExecutableFile(current, stat)) return;
      await writeFileAtomic(owned.path, await handle.readFile(), {
        mode: stat.mode & 0o777,
        syncFile: async (staged) => {
          await applyFileAccess(staged, owned.path, { mode: stat.mode & 0o777, gid: stat.gid });
          await staged.sync();
        },
        renameFile: async (staged, path) => {
          await link(staged, path);
          await unlink(staged);
        },
      });
    };
    try {
      if (!sameExecutableFile(await handle.stat(), stat)) {
        throw new Error(`The executable at ${owned.path} changed during uninstall.`);
      }
      verifyUninstallExecutable(owned);
      try {
        await removeFile(owned.path);
      } catch (cause) {
        if (lstatSync(owned.path, { throwIfNoEntry: false }) === undefined) await restore();
        throw cause;
      }
    } catch (cause) {
      await handle.close();
      throw cause;
    }
    return {
      path: owned.path,
      restore: () => restore().finally(() => handle.close()),
      finish: () => handle.close().then(() => undefined),
    };
  }

  const running = lstatSync(process.execPath, { throwIfNoEntry: false });
  if (running !== undefined && sameExecutableFile(running, stat)) {
    const { stageRunningWindowsExecutable } = await import("../install/windows-self-uninstall");
    return stageRunningWindowsExecutable(
      realpathSync(owned.path),
      () => verifyUninstallExecutable(owned),
      purgedDataRoot,
    );
  }

  // Keep a verified name for the executable only until deleting the record commits.
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  workspaceEntries(workspace);
  const staged = stagedBuildPath(workspace, owned.build.sha256);
  await link(owned.path, staged);
  const discard = async (): Promise<string | undefined> => {
    try {
      await rm(staged, { force: true });
      await removeEmptyWorkspace(workspace);
      return undefined;
    } catch (cause) {
      return `Could not finish cleaning up ${staged}: ${causeMessage(cause)}`;
    }
  };
  try {
    verifyUninstallExecutable(owned);
    await removeFile(owned.path);
  } catch (cause) {
    await discard();
    throw cause;
  }
  return {
    path: staged,
    restore: async () => {
      await link(staged, owned.path);
      await discard();
    },
    finish: discard,
  };
};

/** Called after purge and host cleanup, with the installation's exclusive in-use lock held. */
export const retireInstalledFiles = async ({
  binaryStep,
  recordStep,
  platform,
  removeFile,
  signal,
  purgedDataRoot,
}: InstallRemoval): Promise<readonly UninstallStepResult[]> => {
  const keepRecord: UninstallStepResult = {
    ...recordStep,
    outcome: "manual",
    detail: "Preserve the install record so you can retry uninstall.",
  };
  const manualBinary = (detail = binaryStep.detail): UninstallStepResult =>
    binaryStep.status === "skipped"
      ? { ...binaryStep, outcome: "skipped", detail }
      : { ...binaryStep, outcome: "manual", detail };
  const missingBinary: UninstallStepResult = { ...binaryStep, status: "skipped", outcome: "skipped" };
  let staged: StagedExecutable | undefined;
  try {
    const record = await Effect.runPromise(readInstallRecord(recordStep.target));
    if (record === undefined) {
      return [manualBinary(), { ...recordStep, outcome: "skipped" }];
    }
    const destination = record.data.executable.path;
    const inspected = inspectInstallDestination(
      { recordFile: recordStep.target, platform, destination },
      record,
    );
    if (
      Result.isFailure(inspected) ||
      !sameExecutablePath(destination, binaryStep.target, platform) ||
      (inspected.success !== undefined && binaryStep.status !== "owned")
    ) {
      const current = installedBinaryStep(recordStep.target, binaryStep.target);
      return [manualBinary(current.detail), keepRecord];
    }
    const workspace = installWorkspace(destination);
    signal.throwIfAborted();
    await pruneInstallWorkspace(workspace, new Set(), "fail");
    signal.throwIfAborted();
    await removeEmptyWorkspace(workspace);
    signal.throwIfAborted();
    if (inspected.success !== undefined)
      staged = await stageExecutable(inspected.success, workspace, {
        removeFile,
        ...(purgedDataRoot === undefined ? {} : { purgedDataRoot }),
      });
  } catch (cause) {
    if (signal.aborted) throw cause;
    if (binaryStep.status === "manual") return [{ ...binaryStep, outcome: "manual" }, keepRecord];
    return [
      {
        ...binaryStep,
        status: binaryStep.status === "skipped" ? "manual" : binaryStep.status,
        outcome: "failed",
        error: causeMessage(cause),
      },
      keepRecord,
    ];
  }

  // The executable and record form one step: a failed record delete restores the
  // executable before the operation can be interrupted or let another command in.
  try {
    signal.throwIfAborted();
    await removeFile(recordStep.target);
  } catch (cause) {
    const failedRecord: UninstallStepResult = {
      ...recordStep,
      outcome: "failed",
      error: causeMessage(cause),
    };
    if (staged === undefined) return [missingBinary, failedRecord];
    try {
      await staged.restore();
    } catch (restoreFailure) {
      return [
        {
          ...binaryStep,
          status: "owned",
          outcome: "failed",
          error: `Could not restore the executable from ${staged.path}: ${causeMessage(restoreFailure)}`,
        },
        failedRecord,
      ];
    }
    signal.throwIfAborted();
    return [manualBinary("Kept the executable so you can retry uninstall."), failedRecord];
  }
  const detail = await staged?.finish();
  return [
    staged === undefined
      ? missingBinary
      : { ...binaryStep, status: "owned", outcome: "completed", ...(detail === undefined ? {} : { detail }) },
    { ...recordStep, outcome: "completed" },
  ];
};
