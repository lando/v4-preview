#!/usr/bin/env bun
import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { resolveHostGuidePlatform } from "../build-guide-scenarios.ts";
import { MissingLiveTestBinaryError, type TrackTestChild, runWithLiveTestRoots } from "../live-test-roots.ts";
import { withLiveTestAdmission } from "../test-live-environment.ts";
import { withRunnerOwnedTestRoots } from "../test-preload-roots.ts";
import { TEST_RESULTS_DIR_ENV, parseJUnitReport, testResultsFlags } from "../test-results.ts";
import { GUIDE_E2E_TIMINGS_FILE, parseTestTimings, planTimedShards } from "../test-timing-data.ts";
import {
  type ExpandGuideSelectionOptions,
  INCLUDE_CHANGED_FLAG,
  INCLUDE_DEFERRED_FLAG,
  collectChangedNonSmokeE2eFiles,
} from "./changed-e2e-selection.ts";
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
const SCHEDULED_E2E_FLAG = "--scheduled-e2e";
const EXCLUDE_BROWSER_E2E_FLAG = "--exclude-browser-e2e";
const separatelyScheduledBrowserGuides = new Set(["node-cypress", "node-playwright", "desktop"]);
const scheduledCaSmoke = `${GENERATED_GUIDES}/bun-shell-scripts/smoke-published-url.test.ts`;
const SMOKE_E2E_TEST_NAME_PATTERN = "--test-name-pattern=@smoke.*\\[e2e\\]";
const E2E_TEST_NAME_PATTERN = "--test-name-pattern=\\[e2e\\]";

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

export const expandGuideSelection = async (
  args: ReadonlyArray<string>,
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: ExpandGuideSelectionOptions = {},
): Promise<ReadonlyArray<string>> => {
  const scheduledE2e = args.includes(SCHEDULED_E2E_FLAG);
  const excludeBrowserE2e = args.includes(EXCLUDE_BROWSER_E2E_FLAG);
  if (excludeBrowserE2e && !scheduledE2e) {
    throw new Error(`${EXCLUDE_BROWSER_E2E_FLAG} requires ${SCHEDULED_E2E_FLAG}.`);
  }
  if (scheduledE2e) {
    const { shard, rest } = takeShard(args, SCHEDULED_E2E_FLAG);
    const expectedArgs = excludeBrowserE2e ? 2 : 1;
    if (rest.length !== expectedArgs || env.LANDO_GUIDE_E2E !== "1") {
      throw new Error(
        `${SCHEDULED_E2E_FLAG} requires LANDO_GUIDE_E2E=1 and accepts only --shard and ${EXCLUDE_BROWSER_E2E_FLAG}.`,
      );
    }
    const allFiles = await collectScenarioFiles(root, hasExplicitE2eLayer);
    const files = excludeBrowserE2e
      ? allFiles.filter(
          (file) =>
            !separatelyScheduledBrowserGuides.has(
              file.slice(GENERATED_GUIDES.length + 1).split("/")[0] ?? "",
            ),
        )
      : allFiles;
    if (files.length < (shard?.count ?? 1)) {
      throw new Error(
        `${SCHEDULED_E2E_FLAG} found ${files.length} files for ${shard?.count ?? 1} shards; regenerate guides or lower the shard count.`,
      );
    }
    if (shard === undefined) return [...asPathArgs(files), E2E_TEST_NAME_PATTERN];
    const timingPath = join(root, GUIDE_E2E_TIMINGS_FILE);
    const timings = parseTestTimings(await Bun.file(timingPath).json(), timingPath);
    const selected = planTimedShards(files, shard.count, timings)[shard.index - 1];
    if (selected === undefined) throw new Error(`Missing scheduled shard ${shard.index}/${shard.count}.`);
    return [...asPathArgs(selected.files), E2E_TEST_NAME_PATTERN];
  }
  const nonLive = args.includes(NON_LIVE_FLAG);
  const smokeE2e = args.includes(SMOKE_E2E_FLAG);
  const includeChanged = args.includes(INCLUDE_CHANGED_FLAG);
  const includeDeferred = args.includes(INCLUDE_DEFERRED_FLAG);
  if (includeChanged && (!smokeE2e || nonLive)) {
    throw new Error(`${INCLUDE_CHANGED_FLAG} can only be used with ${SMOKE_E2E_FLAG}.`);
  }
  if (includeDeferred && !includeChanged) {
    throw new Error(`${INCLUDE_DEFERRED_FLAG} can only be used with ${INCLUDE_CHANGED_FLAG}.`);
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
    args.filter(
      (arg) => arg !== SMOKE_E2E_FLAG && arg !== INCLUDE_CHANGED_FLAG && arg !== INCLUDE_DEFERRED_FLAG,
    ),
    SMOKE_E2E_FLAG,
  );
  const smokeFiles = await collectSmokeE2eFiles(root);
  if (smokeFiles.length === 0) {
    throw new Error(
      `${SMOKE_E2E_FLAG} found no @smoke [e2e] scenarios under ${GENERATED_GUIDES}; run \`bun run codegen\` first`,
    );
  }
  const changedExtra = includeChanged
    ? await collectChangedNonSmokeE2eFiles(
        {
          root,
          smokeFiles,
          env,
          reportDeferrals: shard === undefined || shard.index === 1,
          includeDeferred,
        },
        options,
      )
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
  resultsOwner?: string,
): Promise<number> => {
  const live = liveOutputEnabled(env);
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      "test",
      ...(resultsOwner === undefined ? [] : testResultsFlags(resultsOwner, env)),
      ...guideScenarioTestArgs(args, env),
    ],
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

const runScheduledGuideE2e = async (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  track: TrackTestChild,
): Promise<number> => {
  const resultsDir = env[TEST_RESULTS_DIR_ENV];
  if (!resultsDir)
    throw new Error(`${SCHEDULED_E2E_FLAG} requires ${TEST_RESULTS_DIR_ENV} for per-file evidence.`);
  const files = args.filter((arg) => arg.startsWith("./")).map((arg) => arg.slice(2));
  const hasSmoke = files.includes(scheduledCaSmoke);
  const batches = [
    { owner: "scheduled-guide-e2e", files: files.filter((file) => file !== scheduledCaSmoke), env },
    { owner: "scheduled-guide-e2e-ca-smoke", files: hasSmoke ? [scheduledCaSmoke] : [], env },
  ];
  let passed = 0;
  let failed = false;
  for (const batch of batches) {
    if (batch.files.length === 0) continue;
    const ca = env.LANDO_SCHEDULED_GUIDE_SMOKE_CA;
    const smoke = batch.owner === "scheduled-guide-e2e-ca-smoke";
    if (smoke && (!ca || !(await Bun.file(ca).exists()))) {
      console.error("Bun Shell smoke needs LANDO_SCHEDULED_GUIDE_SMOKE_CA pointing to the run's CA PEM.");
      failed = true;
      continue;
    }
    const reportPath = join(resultsDir, `${batch.owner}.xml`);
    await rm(reportPath, { force: true });
    const { LANDO_SCHEDULED_GUIDE_SMOKE_CA: _smokeCa, ...childBaseEnv } = env;
    const childEnv = smoke ? { ...childBaseEnv, CURL_CA_BUNDLE: ca } : childBaseEnv;
    const code = await runTests(
      [...asPathArgs(batch.files), E2E_TEST_NAME_PATTERN],
      childEnv,
      track,
      batch.owner,
    );
    const report = Bun.file(reportPath);
    if (!(await report.exists())) {
      console.error(`Missing scheduled guide JUnit report ${reportPath}`);
      failed = true;
      continue;
    }
    const evidence = await verifyScheduledGuideReport(batch.files, await report.text());
    passed += evidence.passed;
    failed ||= code !== 0 || evidence.incomplete.length > 0;
  }
  if (passed === 0) console.error("Scheduled guide e2e did not report a passing file.");
  return failed || passed === 0 ? 1 : 0;
};

export const verifyScheduledGuideReport = async (
  files: readonly string[],
  report: string,
  root = process.cwd(),
  platform = resolveHostGuidePlatform(),
): Promise<{ readonly passed: number; readonly incomplete: readonly string[] }> => {
  const byFile = Map.groupBy(parseJUnitReport(report), ({ file }) =>
    isAbsolute(file) ? relative(root, file).replaceAll("\\", "/") : file,
  );
  const incomplete = [...byFile.keys()].filter((file) => !files.includes(file));
  let passed = 0;
  for (const file of files) {
    const entries = byFile.get(file) ?? [];
    if (entries.length === 1 && entries[0]?.status === "pass" && entries[0].name.includes(" [e2e]")) {
      passed++;
      continue;
    }
    const prefix = await Bun.file(join(root, file)).slice(0, 2048).text();
    const header = prefix.split(/\r?\n\r?\n/u, 1)[0] ?? "";
    const platforms = /^\/\/ @platforms: (.+)$/mu.exec(header)?.[1]?.trim().split(",") ?? [];
    const authoredSkip = /^\/\/ @(?:skip|variant-skip): .+$/mu.test(header);
    const platformSkip = platforms.length > 0 && !platforms.includes(platform);
    if (
      entries.length === 1 &&
      entries[0]?.status === "skip" &&
      entries[0].name.includes(" [e2e]") &&
      (authoredSkip || platformSkip)
    ) {
      console.log(`Scheduled guide skip (${authoredSkip ? "authored" : platform}): ${file}`);
    } else {
      incomplete.push(file);
    }
  }
  for (const file of incomplete) console.error(`Incomplete scheduled guide evidence: ${file}`);
  return { passed, incomplete };
};

const main = async (): Promise<never> => {
  const cwd = process.cwd();
  const requested = Bun.argv.slice(2);
  const scheduled = requested.includes(SCHEDULED_E2E_FLAG);
  const args = await expandGuideSelection(requested, cwd, process.env, {
    onNotice: (line) => {
      process.stdout.write(`${line}\n`);
    },
  });
  const live = process.env.LANDO_GUIDE_E2E === "1";
  const env = withLiveTestAdmission(process.env, isE2eRun(args, process.env));
  let exitCode = 1;
  try {
    exitCode = await withRunnerOwnedTestRoots({ env, live }, (env) =>
      runWithLiveTestRoots({ live, cwd, env }, (childEnv, track) =>
        scheduled ? runScheduledGuideE2e(args, childEnv, track) : runTests(args, childEnv, track),
      ),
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
