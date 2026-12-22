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
import { resolve } from "node:path";
import { withLiveTestAdmission } from "./test-live-environment.ts";
import { collectTestInventory, isUnitTest } from "./test-ownership.ts";
import { withRunnerOwnedTestRoots } from "./test-preload-roots.ts";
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

/**
 * `--parallel` implies `--isolate` unless `--no-isolate`. This suite shares
 * bunfig.toml preload and Effect layers. Bun 1.4 `--parallel --no-isolate`
 * was tried on shard 1/3 (2026-08-21) and rejected: compiled-binary tests
 * flake when workers share the same outfile. Attempt 1 failed
 * `bug-report` compiled $bunfs smoke and the compiled Linux x64 version/help
 * fast path. Attempt 2 failed compiled app-command aliases and
 * `apps:list --path` on the compiled binary. Serial shard 1 passed
 * (2828 pass / 0 fail).
 */
// CI matrix runners can spend more than Bun's default 5s in a subprocess-based test.
export const SHARD_RUNTIME_FLAGS: ReadonlyArray<string> = ["--timeout=20000"];

export const isShardedUnitTest = isUnitTest;

export const collectShardedTestFiles = async (root: string = REPO_ROOT): Promise<ReadonlyArray<string>> =>
  (await collectTestInventory({ root }))
    .filter((entry) => entry.owners.includes("unit"))
    .map((entry) => entry.path);

export const localUnitTestCommand = (
  files: readonly string[],
  timingsPath?: string,
  resultsFlags: readonly string[] = [],
): readonly string[] => [
  process.execPath,
  "--no-orphans",
  "test",
  ...SHARD_RUNTIME_FLAGS,
  ...(timingsPath === undefined ? [] : [`--timings=${timingsPath}`, "--update-timings"]),
  ...resultsFlags,
  ...files.map((path) => `./${path}`),
];

// CreateProcessW accepts at most 32,767 UTF-16 code units. Reserve room
// for quoting and the executable; the current unit file set already exceeds it.
// A Windows run splits into batches; each writes its own report, `unit.xml`, `unit.2.xml`, ...
export const localUnitTestCommands = (
  files: readonly string[],
  platform: string = process.platform,
  resultsOwner?: string,
): readonly (readonly string[])[] => {
  if (files.length === 0) throw new Error("local unit selection resolved to zero test files");
  const batches: string[][] = [];
  let batch: string[] = [];
  const cost = (args: readonly string[]): number => args.reduce((size, arg) => size + arg.length * 2 + 3, 1);
  const limit = 16_000;
  for (const file of platform === "win32" ? files : []) {
    if (cost(localUnitTestCommand([...batch, file])) > limit) {
      if (cost(localUnitTestCommand([file])) > limit)
        throw new Error(`test path exceeds Windows command budget: ${file}`);
      batches.push(batch);
      batch = [];
    }
    batch.push(file);
  }
  batches.push(platform === "win32" ? batch : [...files]);
  return batches.map((files, index) =>
    localUnitTestCommand(
      files,
      undefined,
      resultsOwner === undefined
        ? []
        : testResultsFlags(index === 0 ? resultsOwner : `${resultsOwner}.${index + 1}`),
    ),
  );
};

export const runLocalUnitTests = async (
  files: readonly string[],
  run: (command: readonly string[]) => Promise<number>,
  platform: string = process.platform,
  resultsOwner?: string,
): Promise<number> => {
  let result = 0;
  for (const command of localUnitTestCommands(files, platform, resultsOwner)) {
    const code = await run(command);
    if (result === 0) result = code;
  }
  return result;
};

/** Each command gets its own runner-owned roots, removed once its child exits. */
export const runUnitTestCommand = (command: readonly string[], cwd: string = REPO_ROOT): Promise<number> =>
  withRunnerOwnedTestRoots(
    { env: withLiveTestAdmission(process.env, false), live: false },
    (env) => Bun.spawn([...command], { cwd, env, stdout: "inherit", stderr: "inherit" }).exited,
  );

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
      (timingsPath) =>
        runUnitTestCommand(localUnitTestCommand(selected, timingsPath, testResultsFlags("unit"))),
      baseline,
      { path, revision, runner: process.env.RUNNER_NAME ?? "unknown" },
    );
    return;
  }
  process.exitCode = await runLocalUnitTests(selected, runUnitTestCommand, process.platform, "unit");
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
    process.exitCode = await runLocalUnitTests(files, runUnitTestCommand, process.platform, "unit");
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
