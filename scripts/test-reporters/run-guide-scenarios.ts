#!/usr/bin/env bun
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { MissingLiveTestBinaryError, type TrackTestChild, runWithLiveTestRoots } from "../live-test-roots.ts";
import { withRunnerOwnedTestRoots } from "../test-preload-roots.ts";
import { rewriteScenarioSourceMappedOutput } from "./scenario-source-mapper.ts";
import { GENERATED_GUIDES, selectSmokeE2eShard } from "./smoke-e2e-shards.ts";

export const LIVE_OUTPUT_ENV = "LANDO_GUIDE_SCENARIO_LIVE_OUTPUT";
export const LIVE_OUTPUT_BANNER =
  "==> guide scenarios: live unmapped bun test output follows (LANDO_GUIDE_SCENARIO_LIVE_OUTPUT=1); the source-mapped document is printed again after the child exits";
export const MAPPED_OUTPUT_BANNER =
  "==> guide scenarios: source-mapped document (authoritative; repeats the live output above)";

export const liveOutputEnabled = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env[LIVE_OUTPUT_ENV] === "1";

export const SMOKE_E2E_FLAG = "--smoke-e2e";
const NON_LIVE_FLAG = "--non-live";
const SMOKE_E2E_TEST_NAME_PATTERN = "--test-name-pattern=@smoke.*\\[e2e\\]";

// scripts/guides/test-render.ts writes these header lines at the top of every generated scenario.
export const isSmokeE2eScenario = (header: string): boolean =>
  /^\/\/ @layer: e2e$/m.test(header) && /^\/\/ @tags: (?:.*,)?@smoke(?:,.*)?$/m.test(header);

const hasExplicitE2eLayer = (prefix: string): boolean => {
  const normalized = prefix.replaceAll("\r\n", "\n");
  const headerEnd = normalized.indexOf("\n\n");
  if (!normalized.startsWith("// @generated\n") || headerEnd === -1) return false;
  const layers = normalized
    .slice(0, headerEnd)
    .split("\n")
    .filter((line) => /^\s*\/\/\s*@layer\b/u.test(line));
  return layers.length === 1 && layers[0] === "// @layer: e2e";
};

const collectScenarioFiles = async (
  root: string,
  selected: (prefix: string) => boolean,
): Promise<readonly string[]> => {
  const files: string[] = [];
  for await (const path of new Bun.Glob(`${GENERATED_GUIDES}/**/*.test.ts`).scan({ cwd: root })) {
    if (selected(await Bun.file(join(root, path)).slice(0, 2048).text())) files.push(path);
  }
  return files.sort();
};

export const collectSmokeE2eFiles = (root: string): Promise<readonly string[]> =>
  collectScenarioFiles(root, isSmokeE2eScenario);

const asPathArgs = (files: readonly string[]): readonly string[] => files.map((file) => `./${file}`);

type Shard = { readonly flag: string; readonly index: number; readonly count: number };

const takeShard = (
  args: ReadonlyArray<string>,
  selection: string,
): { readonly shard: Shard | undefined; readonly rest: ReadonlyArray<string> } => {
  const flags = args.filter((arg) => arg === "--shard" || arg.startsWith("--shard="));
  if (flags.length > 1) throw new Error(`Pass only one --shard for ${selection}.`);
  const flag = flags[0];
  const rest = args.filter((arg) => arg !== flag);
  if (flag === undefined) return { shard: undefined, rest };
  const spec = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(flag);
  const index = Number(spec?.[1]);
  const count = Number(spec?.[2]);
  if (spec === null || index > count) {
    throw new Error(`${selection} takes --shard=<i>/<n> with 1 <= i <= n; got ${flag}`);
  }
  return { shard: { flag, index, count }, rest };
};

export const expandGuideSelection = async (
  args: ReadonlyArray<string>,
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReadonlyArray<string>> => {
  const nonLive = args.includes(NON_LIVE_FLAG);
  if (!nonLive && !args.includes(SMOKE_E2E_FLAG)) return args;
  if (nonLive) {
    const { shard, rest } = takeShard(args, NON_LIVE_FLAG);
    if (rest.length !== 1 || env.LANDO_GUIDE_E2E === "1") {
      throw new Error(
        `${NON_LIVE_FLAG} selects the complete non-live suite and must be used alone (apart from --shard) without LANDO_GUIDE_E2E=1.`,
      );
    }
    const files = await collectScenarioFiles(root, (prefix) => !hasExplicitE2eLayer(prefix));
    if (files.length === 0) {
      throw new Error(
        `${NON_LIVE_FLAG} found no non-live scenarios under ${GENERATED_GUIDES}; run bun run codegen first.`,
      );
    }
    if (shard === undefined) return asPathArgs(files);
    // Bun deals the files round-robin and passes a leg it deals none, which would hide a skipped leg.
    if (files.length < shard.count) {
      throw new Error(
        `${NON_LIVE_FLAG} found ${files.length} non-live scenarios for ${shard.count} shards; lower the shard count`,
      );
    }
    return [...asPathArgs(files), shard.flag];
  }
  const { shard, rest: bunArgs } = takeShard(
    args.filter((arg) => arg !== SMOKE_E2E_FLAG),
    SMOKE_E2E_FLAG,
  );
  const files = await collectSmokeE2eFiles(root);
  if (files.length === 0) {
    throw new Error(
      `${SMOKE_E2E_FLAG} found no @smoke [e2e] scenarios under ${GENERATED_GUIDES}; run \`bun run codegen\` first`,
    );
  }
  if (shard === undefined) return [...asPathArgs(files), SMOKE_E2E_TEST_NAME_PATTERN, ...bunArgs];
  // A shard with no files would hide a skipped leg.
  if (files.length < shard.count) {
    throw new Error(
      `${SMOKE_E2E_FLAG} found ${files.length} @smoke [e2e] scenarios for ${shard.count} shards; lower the shard count`,
    );
  }
  const selected = await selectSmokeE2eShard(files, root, shard);
  return [...asPathArgs(selected), SMOKE_E2E_TEST_NAME_PATTERN, ...bunArgs];
};

// Response.text() owns the buffered read: a hand-rolled getReader() loop over a
// subprocess stream intermittently drops trailing bytes. Live callers get their
// own tee() branch so teeing never touches the authoritative buffer.
export const drainStream = async (
  stream: ReadableStream<Uint8Array>,
  tee: ((chunk: Uint8Array) => void) | null,
): Promise<string> => {
  if (tee === null) return new Response(stream).text();
  const [live, buffered] = stream.tee();
  const pump = (async (): Promise<void> => {
    const reader = live.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      tee(value);
    }
  })();
  const [text] = await Promise.all([new Response(buffered).text(), pump]);
  return text;
};

const isE2eRun = (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>): boolean =>
  env.LANDO_GUIDE_E2E === "1" ||
  args.some((arg, index) => {
    let pattern: string | undefined;
    if (arg.startsWith("--test-name-pattern=")) {
      pattern = arg.slice("--test-name-pattern=".length);
    } else if (arg === "--test-name-pattern" || arg === "-t") {
      pattern = args[index + 1];
    }
    return pattern?.replaceAll("\\", "").includes("[e2e]") === true;
  });

export const guideScenarioTestArgs = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cpus = availableParallelism(),
): ReadonlyArray<string> => {
  const serialArgs = args.some((arg) => arg === "--max-concurrency" || arg.startsWith("--max-concurrency="))
    ? args
    : [...args, "--max-concurrency=1"];
  if (isE2eRun(args, env)) return [...serialArgs, "--parallel=1", "--max-concurrency=1"];
  return args.some((arg) => arg === "--parallel" || arg.startsWith("--parallel="))
    ? serialArgs
    : [...serialArgs, `--parallel=${Math.max(1, Math.min(8, cpus))}`];
};

const runTests = async (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  track: TrackTestChild,
): Promise<number> => {
  const live = liveOutputEnabled(env);
  const proc = Bun.spawn({
    cmd: [process.execPath, "test", ...guideScenarioTestArgs(args, env)],
    cwd: process.cwd(),
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  track(proc);

  try {
    if (live) process.stdout.write(`${LIVE_OUTPUT_BANNER}\n`);
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      drainStream(
        proc.stdout,
        live
          ? (chunk) => {
              process.stdout.write(chunk);
            }
          : null,
      ),
      drainStream(
        proc.stderr,
        live
          ? (chunk) => {
              process.stderr.write(chunk);
            }
          : null,
      ),
    ]);

    if (live) process.stdout.write(`${MAPPED_OUTPUT_BANNER}\n`);
    process.stdout.write(rewriteScenarioSourceMappedOutput(`${stdout}${stderr}`));
    return exitCode;
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await proc.exited;
  }
};

const main = async (): Promise<never> => {
  const cwd = process.cwd();
  const args = await expandGuideSelection(Bun.argv.slice(2), cwd);
  const live = process.env.LANDO_GUIDE_E2E === "1";
  let exitCode = 1;
  try {
    exitCode = await withRunnerOwnedTestRoots({ env: process.env, live }, (env) =>
      runWithLiveTestRoots({ live, cwd, env }, (childEnv, track) => runTests(args, childEnv, track)),
    );
  } catch (error) {
    if (!(error instanceof MissingLiveTestBinaryError)) throw error;
    console.error(error.message);
  }
  // Bun's empty-write callback can precede flushing; end both streams before exiting.
  await Promise.all(
    [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.end(resolve))),
  );
  process.exit(exitCode);
};

if (import.meta.main) await main();
