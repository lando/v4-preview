#!/usr/bin/env bun
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { resolveHostGuidePlatform } from "../build-guide-scenarios.ts";
import { GitChangeError, discoverChanges } from "../git-changes.ts";
import { selectAffectedGuides } from "../guides/affected-guides.ts";
import type { HomeGuideEntry } from "../guides/home-guide-registry.ts";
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
export const INCLUDE_CHANGED_FLAG = "--include-changed";
export const MAX_CHANGED_E2E_SCENARIOS = 6;
export const MAX_CHANGED_E2E_SCENARIO_TIMEOUT_MS = 600_000;
const NON_LIVE_FLAG = "--non-live";
const SMOKE_E2E_TEST_NAME_PATTERN = "--test-name-pattern=@smoke.*\\[e2e\\]";
const E2E_TEST_NAME_PATTERN = "--test-name-pattern=\\[e2e\\]";

// Scenarios that need per-scenario host setup nightly supplies (such as CURL_CA_BUNDLE
// against the local mkcert root when `lando setup` ran with `--skip-install-ca`).
const CHANGED_E2E_NIGHTLY_ONLY_REASONS: Readonly<Record<string, string>> = {
  [`${GENERATED_GUIDES}/bun-shell-scripts/smoke-published-url.test.ts`]:
    "requires nightly's CURL_CA_BUNDLE trust for host curl against local HTTPS",
};

export interface ExpandGuideSelectionOptions {
  readonly onNotice?: (line: string) => void;
  readonly maxChangedE2e?: number;
  readonly maxChangedE2eTimeoutMs?: number;
  /** Test seam: forwarded to `selectAffectedGuides`. */
  readonly entries?: readonly HomeGuideEntry[];
}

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
  for await (const rawPath of new Bun.Glob(`${GENERATED_GUIDES}/**/*.test.ts`).scan({ cwd: root })) {
    const path = rawPath.replaceAll("\\", "/");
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

const isUnavailableHistoryError = (error: GitChangeError): boolean =>
  error.exitCode === 1 &&
  !/not a git repository/i.test(error.stderr) &&
  (error.command.startsWith("git rev-parse ") || error.command.startsWith("git merge-base "));

interface ChangedNonSmokeE2eResult {
  readonly files: readonly string[];
  readonly weights: ReadonlyMap<string, number>;
}

const collectChangedNonSmokeE2eFiles = async (
  root: string,
  smokeFiles: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  emitGlobalNotice: boolean,
  options: ExpandGuideSelectionOptions = {},
): Promise<ChangedNonSmokeE2eResult> => {
  const empty: ChangedNonSmokeE2eResult = { files: [], weights: new Map() };
  const base = env.CI_BASE_SHA?.trim() ?? "";
  const head = env.CI_HEAD_SHA?.trim() ?? "";
  if (base === "" && head === "") return empty;
  if (base === "" || head === "") {
    throw new Error(`${INCLUDE_CHANGED_FLAG} requires both CI_BASE_SHA and CI_HEAD_SHA, or neither.`);
  }
  let changed: Awaited<ReturnType<typeof discoverChanges>>;
  try {
    changed = await discoverChanges(root, { kind: "commits", base, head });
  } catch (error) {
    if (!(error instanceof GitChangeError)) throw error;
    if (isUnavailableHistoryError(error)) {
      if (emitGlobalNotice) {
        options.onNotice?.(
          `::warning title=guide-e2e-changed::Could not resolve diff between CI_BASE_SHA and CI_HEAD_SHA (${error.command} exited ${error.exitCode}); running @smoke scenarios only.`,
        );
      }
      return empty;
    }
    throw new GitChangeError({
      message: error.message,
      command: error.command,
      exitCode: error.exitCode,
      stderr: error.stderr,
      remediation:
        "Ensure this runs inside a git checkout with full history (fetch-depth: 0) and valid CI_BASE_SHA and CI_HEAD_SHA commit references.",
    });
  }
  if (changed.paths.length === 0) return empty;
  const selection = await selectAffectedGuides({
    root,
    changed: changed.paths,
    hostPlatform: resolveHostGuidePlatform(env),
    ...(options.entries === undefined ? {} : { entries: options.entries }),
  });
  if (selection.diagnostics.length > 0) {
    throw new Error(
      `${INCLUDE_CHANGED_FLAG} could not resolve affected guides:\n${selection.diagnostics
        .map((diagnostic) => `  ${diagnostic.code}: ${diagnostic.message}`)
        .join("\n")}`,
    );
  }
  const smokeSet = new Set(smokeFiles);
  const candidates = new Map<string, number>();
  for (const guide of selection.guides) {
    for (const variant of guide.variants) {
      if (variant.layer !== "e2e" || variant.skip !== undefined) continue;
      if (smokeSet.has(variant.generatedFile)) continue;
      const existing = candidates.get(variant.generatedFile);
      if (existing === undefined || variant.timeoutMs > existing) {
        candidates.set(variant.generatedFile, variant.timeoutMs);
      }
    }
  }
  if (candidates.size === 0) return empty;
  const maxTimeoutMs = options.maxChangedE2eTimeoutMs ?? MAX_CHANGED_E2E_SCENARIO_TIMEOUT_MS;
  const eligible: Array<{ readonly file: string; readonly timeoutMs: number }> = [];
  const deferred: string[] = [];
  for (const [file, timeoutMs] of [...candidates.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const nightlyReason = CHANGED_E2E_NIGHTLY_ONLY_REASONS[file];
    if (nightlyReason !== undefined) {
      deferred.push(`${file} (${nightlyReason})`);
      continue;
    }
    if (timeoutMs > maxTimeoutMs) {
      deferred.push(`${file} (timeout ${timeoutMs}ms > ${maxTimeoutMs}ms)`);
      continue;
    }
    eligible.push({ file, timeoutMs });
  }
  if (deferred.length > 0 && emitGlobalNotice) {
    options.onNotice?.(
      `::notice title=guide-e2e-changed::Deferring ${deferred.length} changed non-@smoke [e2e] scenario(s) to nightly: ${deferred.join(", ")}`,
    );
  }
  if (eligible.length === 0) return empty;
  const missing: string[] = [];
  for (const { file } of eligible) {
    if (!(await Bun.file(join(root, file)).exists())) missing.push(file);
  }
  if (missing.length > 0) {
    throw new Error(
      `${INCLUDE_CHANGED_FLAG} selected generated scenario file(s) missing on disk: ${missing.join(", ")}. Run \`bun run codegen\` first.`,
    );
  }
  const maxChanged = options.maxChangedE2e ?? MAX_CHANGED_E2E_SCENARIOS;
  if (eligible.length > maxChanged) {
    if (emitGlobalNotice) {
      options.onNotice?.(
        `::notice title=guide-e2e-changed::Skipping ${eligible.length} changed non-@smoke [e2e] scenarios (cap: ${maxChanged}); nightly covers the full [e2e] sweep.`,
      );
    }
    return empty;
  }
  return {
    files: eligible.map(({ file }) => file),
    weights: new Map(eligible.map(({ file, timeoutMs }) => [file, Math.round(timeoutMs / 4)])),
  };
};

export const expandGuideSelection = async (
  args: ReadonlyArray<string>,
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: ExpandGuideSelectionOptions = {},
): Promise<ReadonlyArray<string>> => {
  const nonLive = args.includes(NON_LIVE_FLAG);
  const smokeE2e = args.includes(SMOKE_E2E_FLAG);
  const includeChanged = args.includes(INCLUDE_CHANGED_FLAG);
  if (includeChanged && (!smokeE2e || nonLive)) {
    throw new Error(`${INCLUDE_CHANGED_FLAG} can only be used with ${SMOKE_E2E_FLAG}.`);
  }
  if (!nonLive && !smokeE2e) return args;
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
    args.filter((arg) => arg !== SMOKE_E2E_FLAG && arg !== INCLUDE_CHANGED_FLAG),
    SMOKE_E2E_FLAG,
  );
  const smokeFiles = await collectSmokeE2eFiles(root);
  if (smokeFiles.length === 0) {
    throw new Error(
      `${SMOKE_E2E_FLAG} found no @smoke [e2e] scenarios under ${GENERATED_GUIDES}; run \`bun run codegen\` first`,
    );
  }
  const emitGlobalNotice = shard === undefined || shard.index === 1;
  const changedExtra = includeChanged
    ? await collectChangedNonSmokeE2eFiles(root, smokeFiles, env, emitGlobalNotice, options)
    : { files: [], weights: new Map<string, number>() };
  const extraFiles = changedExtra.files;
  if (shard === undefined) {
    if (extraFiles.length > 0) {
      options.onNotice?.(
        `::notice title=guide-e2e-changed::Including ${extraFiles.length} changed non-@smoke [e2e] scenario(s): ${extraFiles.join(", ")}`,
      );
    }
    const allFiles = [...smokeFiles, ...extraFiles].sort();
    const pattern = extraFiles.length > 0 ? E2E_TEST_NAME_PATTERN : SMOKE_E2E_TEST_NAME_PATTERN;
    return [...asPathArgs(allFiles), pattern, ...bunArgs];
  }
  // A shard with no @smoke files would hide a skipped leg even if changed guides added extras.
  if (smokeFiles.length < shard.count) {
    throw new Error(
      `${SMOKE_E2E_FLAG} found ${smokeFiles.length} @smoke [e2e] scenarios for ${shard.count} shards; lower the shard count`,
    );
  }
  const selected = await selectSmokeE2eShard(smokeFiles, root, shard, extraFiles, changedExtra.weights);
  const smokeSet = new Set(smokeFiles);
  const shardExtra = selected.filter((file) => !smokeSet.has(file));
  if (shardExtra.length > 0) {
    options.onNotice?.(
      `::notice title=guide-e2e-changed::Including ${shardExtra.length} changed non-@smoke [e2e] scenario(s) in shard ${shard.index}/${shard.count}: ${shardExtra.join(", ")}`,
    );
  }
  const pattern = shardExtra.length > 0 ? E2E_TEST_NAME_PATTERN : SMOKE_E2E_TEST_NAME_PATTERN;
  return [...asPathArgs(selected), pattern, ...bunArgs];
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
  const args = await expandGuideSelection(Bun.argv.slice(2), cwd, process.env, {
    onNotice: (line) => {
      process.stdout.write(`${line}\n`);
    },
  });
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
