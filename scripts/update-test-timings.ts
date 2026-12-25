#!/usr/bin/env bun
/**
 * Refresh committed `.bun-test-timings.json` from the collected shard file set.
 *
 * The unit shard planner balances from this file.
 * The ownership inventory supplies the same unit file set to local and CI runs.
 */
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";

import { collectShardedTestFiles, runUnitTestFiles } from "./test-shards.ts";
import { TEST_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

interface RefreshOptions {
  readonly files: ReadonlyArray<string>;
  readonly repoRoot: string;
  readonly runTests?: (
    files: readonly string[],
    options: { readonly cwd: string; readonly timingsPath: string },
  ) => Promise<number>;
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
  runTests = runUnitTestFiles,
}: RefreshOptions): Promise<number> => {
  if (files.length === 0) {
    throw new Error("update-test-timings resolved to zero test files");
  }
  const candidateRoot = await mkdtemp(resolve(repoRoot, ".bun-test-timings-"));
  const candidatePath = resolve(candidateRoot, "candidate.json");
  try {
    console.error(`[update-test-timings] measuring ${files.length} files -> ${TEST_TIMINGS_FILE}`);
    const exitCode = await runTests(files, { cwd: repoRoot, timingsPath: candidatePath });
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
  });
}
