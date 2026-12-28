import { lstatSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import type { normalizeHostPlatform } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import {
  inspectInstallDestination,
  inspectOwnedExecutable,
  sameExecutableFile,
} from "../install/owned-executable";
import { installWorkspace, pruneInstallWorkspace } from "../install/previous-builds";
import { readInstallRecord, withInstallRecordLock } from "../install/record";
import type { UninstallPlanStep } from "./uninstall";
import { installedBinaryStep } from "./uninstall-plan-steps";

interface InstallRemoval {
  readonly recordFile: string;
  readonly platform: ReturnType<typeof normalizeHostPlatform>;
  readonly removeInstallFile: (target: string) => Promise<void>;
}

export const removeUninstallRecord = async ({
  recordFile,
  platform,
  removeInstallFile,
}: InstallRemoval): Promise<void> => {
  // Setup rewrites the record under this lock; removing it outside the lock could let that
  // rewrite bring the record back.
  await Effect.runPromise(
    withInstallRecordLock(
      recordFile,
      "uninstall",
      Effect.gen(function* () {
        const record = yield* readInstallRecord(recordFile);
        const destination = record?.data.executable.path;
        if (destination === undefined) return;
        const current = inspectInstallDestination({ recordFile, platform, destination }, record);
        if (Result.isFailure(current)) return yield* current.failure;
        yield* Effect.tryPromise({
          try: async () => {
            // An install may have acquired the lock since the executable step.
            if (current.success !== undefined)
              throw new Error(`Lando was installed at ${destination} during uninstall; rerun uninstall.`);
            const directory = installWorkspace(destination);
            await pruneInstallWorkspace(directory, new Set(), "fail");
            try {
              await rmdir(directory);
            } catch (cause) {
              if (!isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTEMPTY")) throw cause;
            }
            await removeInstallFile(recordFile);
          },
          catch: (cause) => cause,
        });
      }),
    ),
  );
};

export const removeUninstallExecutable = (
  step: UninstallPlanStep,
  { recordFile, platform, removeInstallFile }: InstallRemoval,
): Promise<UninstallPlanStep> =>
  Effect.runPromise(
    withInstallRecordLock(
      recordFile,
      "uninstall",
      Effect.gen(function* () {
        const current = inspectOwnedExecutable({ recordFile, platform, destination: step.target });
        if (Result.isFailure(current)) return installedBinaryStep(recordFile, step.target);
        const detail = yield* Effect.tryPromise({
          try: async () => {
            const stat = lstatSync(step.target, { throwIfNoEntry: false });
            if (stat === undefined || !sameExecutableFile(stat, current.success.stat)) {
              throw new Error(`The executable at ${step.target} changed during uninstall.`);
            }
            if (platform === "win32") {
              const running = lstatSync(process.execPath, { throwIfNoEntry: false });
              if (running !== undefined && sameExecutableFile(running, stat)) {
                const { removeRunningWindowsExecutable } = await import("../install/windows-self-uninstall");
                return removeRunningWindowsExecutable(step.target);
              }
            }
            await removeInstallFile(step.target);
            return undefined;
          },
          catch: (cause) => cause,
        });
        return detail === undefined ? step : { ...step, detail };
      }),
    ),
  );
