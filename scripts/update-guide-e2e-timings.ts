#!/usr/bin/env bun
/**
 * Refresh committed `.guide-e2e-timings.json` from recent Linux x64 guide e2e legs.
 *
 * `run-guide-scenarios.ts` balances its `--smoke-e2e` and `--e2e` shards from this file.
 * Each job log in GUIDE_E2E_JOBS carries Bun's per-test durations under a
 * `##[group]<file>:` header; every scenario file gets the median of its recorded runs.
 *
 * Usage: bun run scripts/update-guide-e2e-timings.ts [--runs=<n>]
 */
import { resolve } from "node:path";
import { Schema } from "effect";
import { collectE2eFiles } from "./test-reporters/run-guide-scenarios.ts";
import { GUIDE_E2E_TIMINGS_FILE, parseTestTimings } from "./test-timing-data.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
// CI times the @smoke scenarios many times a day; only nightly runs the rest.
const GUIDE_E2E_JOBS = [
  { workflow: "ci.yml", namePrefix: "guide-e2e-linux-x64-runner" },
  { workflow: "nightly.yml", namePrefix: "guide-e2e (linux-x64," },
] as const;
const DEFAULT_RUNS = 30;

const LOG_LINE =
  /^(?:\S+Z )?(?:##\[group\](?<file>\S+\.test\.ts):|\((?<status>pass|fail)\) .* \[e2e\](?: \[(?<ms>[\d.]+)ms\])?)$/u;

/**
 * Per-file durations of the passing scenarios in one job log. A file with a failing
 * or unfinished test has no sample. Live output repeats each group in the source-mapped
 * document, so a repeated group replaces its earlier sample instead of adding to it.
 */
export const parseGuideE2eLog = (log: string): ReadonlyMap<string, number> => {
  const durations = new Map<string, number>();
  const failed = new Set<string>();
  let current: string | undefined;
  for (const line of log.split(/\r?\n/u)) {
    const groups = LOG_LINE.exec(line)?.groups;
    if (groups === undefined) continue;
    if (groups.file !== undefined) {
      current = groups.file;
      durations.delete(current);
      failed.delete(current);
    } else if (current !== undefined && groups.status === "fail") {
      failed.add(current);
    } else if (current !== undefined) {
      durations.set(current, (durations.get(current) ?? 0) + Number(groups.ms ?? 0));
    }
  }
  return new Map(
    [...durations].filter(([file]) => !failed.has(file)).map(([file, ms]) => [file, Math.round(ms)]),
  );
};

/**
 * The median sample of each inventory file. A file with no sample keeps its committed
 * value or stays untimed; files outside the inventory are dropped.
 */
export const medianTimings = (
  jobs: readonly ReadonlyMap<string, number>[],
  inventory: readonly string[],
  previous: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> => {
  const timings = new Map<string, number>();
  for (const file of inventory.toSorted()) {
    const samples = jobs.flatMap((job) => job.get(file) ?? []).sort((a, b) => a - b);
    const middle = (samples.length - 1) / 2;
    const low = samples[Math.floor(middle)];
    const high = samples[Math.ceil(middle)];
    const median =
      low === undefined || high === undefined ? previous.get(file) : Math.round((low + high) / 2);
    if (median !== undefined) timings.set(file, median);
  }
  return timings;
};

class GitHubCliError extends Error {
  override readonly name = "GitHubCliError";
  constructor(
    readonly command: string,
    readonly exitCode: number,
  ) {
    super(`gh ${command} exited ${exitCode}.`);
  }
}

const gh = async (args: readonly string[]): Promise<string> => {
  const child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (exit !== 0) throw new GitHubCliError(args.join(" "), exit);
  return output;
};

const RunIds = Schema.fromJsonString(Schema.Array(Schema.Struct({ databaseId: Schema.Int })));

// Expired logs and transient API errors cost one sample, not the refresh.
const skipUnavailable = async <A>(fetch: () => Promise<A>, fallback: A): Promise<A> => {
  try {
    return await fetch();
  } catch (error) {
    if (!(error instanceof GitHubCliError)) throw error;
    console.error(`[update-guide-e2e-timings] skipped: ${error.message}`);
    return fallback;
  }
};

const collectJobLogs = async (
  { workflow, namePrefix }: (typeof GUIDE_E2E_JOBS)[number],
  runs: number,
): Promise<readonly ReadonlyMap<string, number>[]> => {
  const listed = await gh([
    "run",
    "list",
    "--workflow",
    workflow,
    "--status",
    "completed",
    "--limit",
    String(runs),
    "--json",
    "databaseId",
  ]);
  const jobs: ReadonlyMap<string, number>[] = [];
  for (const { databaseId } of Schema.decodeUnknownSync(RunIds)(listed)) {
    const ids = await skipUnavailable(
      async () =>
        (
          await gh([
            "api",
            "--paginate",
            `repos/{owner}/{repo}/actions/runs/${databaseId}/jobs?filter=all&per_page=100`,
            "--jq",
            `.jobs[] | select(.name | startswith("${namePrefix}")) | .id`,
          ])
        )
          .split("\n")
          .filter((id) => id !== ""),
      [],
    );
    for (const id of ids) {
      const log = await skipUnavailable(
        () => gh(["api", `repos/{owner}/{repo}/actions/jobs/${id}/logs`]),
        "",
      );
      const durations = parseGuideE2eLog(log);
      if (durations.size > 0) jobs.push(durations);
    }
  }
  return jobs;
};

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const runs = Number(/^--runs=([1-9]\d*)$/u.exec(args[0] ?? `--runs=${DEFAULT_RUNS}`)?.[1]);
  if (args.length > 1 || !Number.isSafeInteger(runs))
    throw new Error("usage: update-guide-e2e-timings.ts [--runs=<n>]");
  const path = resolve(REPO_ROOT, GUIDE_E2E_TIMINGS_FILE);
  const previous = (await Bun.file(path).exists())
    ? parseTestTimings(await Bun.file(path).json(), GUIDE_E2E_TIMINGS_FILE)
    : new Map<string, number>();
  const jobs: ReadonlyMap<string, number>[] = [];
  for (const source of GUIDE_E2E_JOBS) jobs.push(...(await collectJobLogs(source, runs)));
  const timings = medianTimings(jobs, await collectE2eFiles(REPO_ROOT), previous);
  console.error(`[update-guide-e2e-timings] ${jobs.length} job logs -> ${timings.size} scenarios`);
  await Bun.write(path, `${JSON.stringify({ version: 1, files: Object.fromEntries(timings) }, null, 2)}\n`);
}
