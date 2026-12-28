import { join } from "node:path";
import { readInstallRecord } from "@lando/engine/install/record";
import { Effect, Result } from "effect";
import { inspectOwnedExecutable } from "../engine/src/install/owned-executable.ts";
import { LifecycleJourneyError } from "./install-lifecycle-journey-runner.ts";

type JourneyCommand = (id: string, argv: readonly string[], expected?: "killed") => Promise<string>;

export const buildLifecycleCandidate = async (
  command: JourneyCommand,
  workDir: string,
  initialVersion: string,
) => {
  const [, series, patch] = /^(\d+\.\d+)\.(\d+)/u.exec(initialVersion) ?? [];
  if (series === undefined || patch === undefined) {
    throw new LifecycleJourneyError(`Expected an installed release version, got ${initialVersion}.`);
  }
  const candidateVersion = `${series}.${Number(patch) + 1}-lifecycle.1`;
  const candidate = join(workDir, process.platform === "win32" ? "update-candidate.exe" : "update-candidate");
  await command("build-update-candidate", [
    process.execPath,
    join(import.meta.dirname, "build-compiled-binary.ts"),
    "--outfile",
    candidate,
    "--version",
    candidateVersion,
  ]);
  return { initialVersion, candidate, candidateVersion };
};

export const assertLifecycleExecutable = (recordFile: string, destination: string, sha256: string) => {
  const ownership = inspectOwnedExecutable({ recordFile, platform: process.platform, destination });
  if (Result.isFailure(ownership)) throw new LifecycleJourneyError(ownership.failure.message);
  if (ownership.success.build.sha256 !== sha256) {
    throw new LifecycleJourneyError("Installed digest differs from compiled payload.");
  }
};

export const exerciseLifecycleReplacement = async (
  command: JourneyCommand,
  location: { readonly installed: string; readonly recordFile: string },
  build: {
    readonly candidate: string;
    readonly candidateVersion: string;
    readonly initialVersion: string;
  },
) => {
  const worker = join(import.meta.dirname, "install-lifecycle-journey-update-child.ts");
  const update = [process.execPath, worker, build.candidate, build.candidateVersion];
  const checkVersion = async (phase: string, expected: string) => {
    const actual = (await command(`${phase}-version`, [location.installed, "--version"])).trim();
    if (actual !== expected)
      throw new LifecycleJourneyError(`${phase}: expected ${expected}, got ${actual}.`);
  };
  await command("update-interrupted", [...update, "interrupt"], "killed");
  const record = await Effect.runPromise(readInstallRecord(location.recordFile));
  if (record?.data.executable.builds[0].version !== build.candidateVersion) {
    throw new LifecycleJourneyError("Interrupted update did not publish the candidate record.");
  }
  await checkVersion("interrupted", build.initialVersion);
  await command("update-retry", [...update, "replace"]);
  await checkVersion("updated", build.candidateVersion);
  // Run the same CLI from the external copy on Windows to leave the installed image unlocked.
  const rollback = process.platform === "win32" ? build.candidate : location.installed;
  await command("update-rollback", [rollback, "update", "--rollback"]);
  await checkVersion("rolled-back", build.initialVersion);
  await command("update-forward", [...update, "replace"]);
  await checkVersion("forward", build.candidateVersion);
};
