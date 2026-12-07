#!/usr/bin/env bun
/**
 * Refresh committed `.bun-test-timings.json` from the collected shard file set.
 *
 * The unit shard planner balances from this file.
 * The ownership inventory supplies the same unit file set to local and CI runs.
 */
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { collectShardedTestFiles, localUnitTestCommand, runUnitTestCommand } from "./test-shards.ts";
import { TEST_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const timingRefreshCommand = (
  files: readonly string[],
  timingsFile: string = TEST_TIMINGS_FILE,
): readonly string[] => localUnitTestCommand(files, timingsFile);

interface RefreshOptions {
  readonly files: ReadonlyArray<string>;
  readonly repoRoot: string;
  readonly runTests: (cmd: ReadonlyArray<string>, cwd: string) => Promise<number>;
}

const validateCandidate = (contents: string, files: ReadonlyArray<string>): void => {
  const timings = parseTestTimings(JSON.parse(contents), "local timing candidate");
  if (
    timings.size !== files.length ||
    new Set(files).size !== files.length ||
    files.some((file) => !timings.has(file))
  ) {
    throw new Error("update-test-timings produced incomplete or invalid file timings");
  }
};

export const refreshTestTimings = async ({
  files,
  repoRoot,
  runTests: execute,
}: RefreshOptions): Promise<number> => {
  if (files.length === 0) {
    throw new Error("update-test-timings resolved to zero test files");
  }
  const candidateRoot = await mkdtemp(resolve(repoRoot, ".bun-test-timings-"));
  const candidatePath = resolve(candidateRoot, "candidate.json");
  try {
    console.error(`[update-test-timings] measuring ${files.length} files -> ${TEST_TIMINGS_FILE}`);
    const exitCode = await execute(timingRefreshCommand(files, candidatePath), repoRoot);
    if (exitCode !== 0) return exitCode;
    validateCandidate(await readFile(candidatePath, "utf8"), files);
    await rename(candidatePath, resolve(repoRoot, TEST_TIMINGS_FILE));
    return 0;
  } finally {
    await rm(candidateRoot, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  process.exitCode = await refreshTestTimings({
    files: await collectShardedTestFiles(),
    repoRoot: REPO_ROOT,
    runTests: runUnitTestCommand,
  });
}
