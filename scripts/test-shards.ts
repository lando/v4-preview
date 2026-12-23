#!/usr/bin/env bun
/**
 * Deterministic unit-test sharding for CI.
 *
 * Default (no args): print the shard commands CI should run, one per line.
 * `--run <i>/<n>`: execute shard `i` of `n` via `bun --no-orphans test`.
 * Refresh the full timings file with `update-test-timings.ts`.
 *
 * The ownership inventory supplies the same unit file set to local and CI runs.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withLiveTestAdmission } from "./test-live-environment.ts";
import { collectTestInventory, isUnitTest } from "./test-ownership.ts";
import { testTempDirectory, withRunnerOwnedTestRoots } from "./test-preload-roots.ts";
import { testResultsFlags } from "./test-results.ts";
import { UNIT_SHARD_COUNT } from "./test-selections.ts";
import { TEST_TIMINGS_FILE, parseTestTimings, planTimedShards } from "./test-timing-data.ts";
import { runMeasuredUnitShard } from "./unit-shard-timings.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const unitShardCommands = (): ReadonlyArray<string> =>
  Array.from(
    { length: UNIT_SHARD_COUNT },
    (_, index) => `bun run test:unit:shard ${index + 1}/${UNIT_SHARD_COUNT}`,
  );

export const isShardedUnitTest = isUnitTest;

export const collectShardedTestFiles = async (root: string = REPO_ROOT): Promise<ReadonlyArray<string>> =>
  (await collectTestInventory({ root }))
    .filter((entry) => entry.owners.includes("unit"))
    .map((entry) => entry.path);

export const spawnWithSignals = async (
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> => {
  const child = Bun.spawn([...command], { cwd, env, stdout: "inherit", stderr: "inherit" });
  const cancel = (): void => child.kill();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
};

/** The list and runner-owned roots both live until Bun exits. */
export const runUnitTestFiles = async (
  files: readonly string[],
  {
    cwd = REPO_ROOT,
    env = process.env,
    timingsPath,
    resultsOwner,
  }: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timingsPath?: string | undefined;
    readonly resultsOwner?: string;
  } = {},
): Promise<number> => {
  if (files.length === 0) throw new Error("unit selection resolved to zero test files");
  const multiline = files.find((path) => /[\r\n]/u.test(path));
  if (multiline !== undefined)
    throw new Error(`test path contains a line break: ${JSON.stringify(multiline)}`);
  // Bun can silently skip a missing path, including one removed after collection.
  const exists = await Promise.all(files.map((path) => Bun.file(resolve(cwd, path)).exists()));
  const missing = files[exists.indexOf(false)];
  if (missing !== undefined) throw new Error(`selected test file is missing: ${missing}`);

  return withRunnerOwnedTestRoots(
    { env: withLiveTestAdmission(env, false), live: false },
    async (runnerEnv) => {
      const directory = await mkdtemp(resolve(testTempDirectory(runnerEnv), "lando-unit-test-files-"));
      try {
        const list = join(directory, "files.txt");
        await Bun.write(list, `${files.map((path) => `./${path}`).join("\n")}\n`);
        // Stay serial: Bun 1.4 shard trials with --parallel --no-isolate raced on compiled outfiles.
        const command = [
          process.execPath,
          "--no-orphans",
          "test",
          // CI matrix runners can spend more than Bun's default 5s in a subprocess-based test.
          "--timeout=20000",
          `--files-from=${list}`,
          ...(timingsPath === undefined ? [] : [`--timings=${timingsPath}`, "--update-timings"]),
          ...(resultsOwner === undefined ? [] : testResultsFlags(resultsOwner, env)),
        ];
        return await spawnWithSignals(command, runnerEnv, cwd);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
};

const parseShardSpec = (spec: string): { readonly index: number; readonly count: number } => {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec);
  if (match === null) {
    throw new Error(`invalid shard spec "${spec}"; expected <i>/<n>, e.g. 2/${UNIT_SHARD_COUNT}`);
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (index > count) {
    throw new Error(`shard index ${index} exceeds shard count ${count}`);
  }
  return { index, count };
};

export const selectUnitShard = (
  files: readonly string[],
  spec: string,
  timings: ReadonlyMap<string, number>,
): readonly string[] => {
  const { index, count } = parseShardSpec(spec);
  const selected = planTimedShards(files, count, timings)[index - 1];
  if (selected === undefined) throw new RangeError(`shard index ${index} is not in the plan`);
  return selected.files;
};

const runShard = async (spec: string): Promise<void> => {
  const files = await collectShardedTestFiles();
  const baseline = parseTestTimings(
    await Bun.file(resolve(REPO_ROOT, TEST_TIMINGS_FILE)).json(),
    TEST_TIMINGS_FILE,
  );
  const selected = selectUnitShard(files, spec, baseline);
  console.error(`[test-shards] shard ${spec}: ${selected.length}/${files.length} files`);
  const path = process.env.LANDO_TEST_SHARD_TIMINGS;
  const revision = process.env.GITHUB_SHA;
  if (process.platform === "linux" && path && revision) {
    process.exitCode = await runMeasuredUnitShard(
      (timingsPath) => runUnitTestFiles(selected, { timingsPath, resultsOwner: "unit" }),
      baseline,
      { path, revision, runner: process.env.RUNNER_NAME ?? "unknown" },
    );
    return;
  }
  process.exitCode = await runUnitTestFiles(selected, { resultsOwner: "unit" });
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  if (args[0] === "--local" || args[0] === "--list") {
    if (args.length !== 1) throw new Error(`${args[0]} accepts no additional arguments`);
    const files = await collectShardedTestFiles();
    if (files.length === 0) throw new Error("unit selection resolved to zero test files");
    if (args[0] === "--list") {
      for (const file of files) console.log(file);
      return;
    }
    process.exitCode = await runUnitTestFiles(files, { resultsOwner: "unit" });
    return;
  }
  if (args[0] === "--run") {
    const rest = args.slice(1);
    const updateTimings = rest.includes("--update-timings");
    const spec = rest.find((arg) => arg !== "--update-timings");
    if (spec === undefined) {
      throw new Error(`--run requires a shard spec, e.g. --run 1/${UNIT_SHARD_COUNT}`);
    }
    if (updateTimings) {
      throw new Error("to refresh the full timings file, use bun run scripts/update-test-timings.ts");
    }
    const unknown = rest.filter((arg) => arg !== spec && arg !== "--update-timings");
    if (unknown.length > 0) {
      throw new Error(`unknown arguments: ${unknown.join(" ")}`);
    }
    await runShard(spec);
    return;
  }
  if (args.length > 0) {
    throw new Error(`unknown arguments: ${args.join(" ")}`);
  }
  for (const command of unitShardCommands()) {
    console.log(command);
  }
};

if (import.meta.main) {
  await main();
}
