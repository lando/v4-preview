#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  DEFAULT_WINDOW_DAYS,
  GITHUB_ISSUE_BODY_LIMIT,
  type JobBinding,
  bunTestBindings,
  classifySkippedTests,
  fitSkipReportIssue,
  parseSkipJobLog,
  scheduleCrons,
  selectDailySuccessfulMainRuns,
  takeRunsWithinBudget,
  windowDaysFromCrons,
  yamlJobIdForName,
} from "./ci-skip-report-data.ts";
import { MAX_FILE_BYTES, MAX_TOTAL_BYTES } from "./ci-test-history.ts";
import {
  type CiRun,
  CiTimingReportError,
  type GitHubGet,
  GitHubUnavailableError,
  RUN_FETCH_CONCURRENCY,
  collectCiRuns,
} from "./ci-timing-source.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";
import { EXPECTED_SKIPS, collectTestInventory } from "./test-ownership.ts";
import { TEST_SELECTIONS, type TestSelection } from "./test-selections.ts";

export const SKIP_REPORT_ISSUE = {
  title: "CI skip report",
  marker: "<!-- lando-ci-skip-report:v1 -->",
} as const;

class GitHubCliError extends Error {
  override readonly name = "GitHubCliError";
  constructor(
    readonly operation: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`gh ${operation} failed (${exitCode}): ${stderr.trim()}`);
  }
}

async function gh(args: readonly string[], input?: string, timeout = 120_000): Promise<string> {
  const child = Bun.spawn(["gh", ...args], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new GitHubCliError(args.join(" "), code, error);
  return output;
}

const RETRY_DELAYS_MS = [400, 800, 1_600, 3_200];

const isBadGateway = (error: unknown): error is GitHubCliError =>
  error instanceof GitHubCliError && /^gh: (?:HTTP 502|.* \(HTTP 502\))$/m.test(error.stderr);

const githubGet: GitHubGet = async (args) => {
  for (const delayMs of [...RETRY_DELAYS_MS, undefined]) {
    try {
      return await gh(args);
    } catch (error) {
      if (!isBadGateway(error)) throw error;
      if (delayMs === undefined) throw new GitHubUnavailableError(error.message);
      await Bun.sleep(delayMs);
    }
  }
  throw new GitHubUnavailableError(`gh ${args.join(" ")} made no attempt`);
};

const mapBounded = async <A, B>(
  items: readonly A[],
  limit: number,
  run: (item: A) => Promise<B>,
): Promise<B[]> => {
  const results: B[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await run(items[index] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const usage = "Usage: bun run scripts/ci-skip-report.ts [--window-days <n>] [--branch <name>] [--print]";

const optionsFrom = (args: readonly string[]) => {
  let windowDays = DEFAULT_WINDOW_DAYS;
  let branch = "main";
  let print = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; ) {
    const option = args[index];
    if (option === "--print") {
      if (seen.has(option)) throw new CiTimingReportError(usage);
      seen.add(option);
      print = true;
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (!option || !value || value.startsWith("--") || seen.has(option)) {
      throw new CiTimingReportError(usage);
    }
    seen.add(option);
    if (option === "--window-days") {
      windowDays = Number(value);
      if (!Number.isSafeInteger(windowDays) || windowDays < 1) {
        throw new CiTimingReportError("window-days must be a positive integer.");
      }
    } else if (option === "--branch") branch = value;
    else throw new CiTimingReportError(`Unknown option ${option}.`);
    index += 2;
  }
  return { windowDays, branch, print };
};

const ownerBindings = async (): Promise<ReadonlyMap<string, readonly JobBinding[]>> => {
  const selectionById = new Map<string, TestSelection>(
    TEST_SELECTIONS.map((selection) => [selection.id, selection]),
  );
  const owners = new Map<string, JobBinding[]>();
  for (const entry of await collectTestInventory()) {
    const fileBindings: JobBinding[] = [];
    const seen = new Set<string>();
    const add = (binding: JobBinding) => {
      const key = `${binding.workflow}\0${binding.job}`;
      if (seen.has(key)) return;
      seen.add(key);
      fileBindings.push(binding);
    };
    for (const owner of entry.owners) {
      if (owner === "unit") add({ workflow: "ci.yml", job: "unit-tests-linux-x64-shard" });
      else if (owner === "manual") continue;
      else {
        const selection = selectionById.get(owner);
        if (selection === undefined || selection.runner === "go") continue;
        for (const job of selection.jobs) add(job);
      }
    }
    if (fileBindings.length > 0) owners.set(entry.path, fileBindings);
  }
  return owners;
};

export const jobLogApiArgs = (repo: string, jobId: number): readonly string[] => [
  "api",
  "--allow-escape-sequences",
  "-H",
  "Accept: application/vnd.github.v3.raw",
  `repos/${repo}/actions/jobs/${jobId}/logs`,
];

const fetchJobLog = async (get: GitHubGet, repo: string, jobId: number): Promise<string | undefined> => {
  try {
    return await get(jobLogApiArgs(repo, jobId));
  } catch (error) {
    if (error instanceof GitHubUnavailableError) throw error;
    console.error(`Skipping job ${jobId} logs: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};

type RunLogs = {
  readonly createdAtMs: number;
  readonly bytes: number;
  readonly jobs: readonly {
    readonly workflow: string;
    readonly jobId: string;
    readonly jobName: string;
    readonly runId: number;
    readonly createdAtMs: number;
    readonly log: string | undefined;
  }[];
};

const collectRunLogs = async (
  get: GitHubGet,
  repo: string,
  workflow: string,
  run: CiRun,
  bindings: readonly JobBinding[],
): Promise<RunLogs> => {
  const attempt = run.attempts.at(-1);
  const candidates =
    attempt === undefined || attempt.cancelled
      ? []
      : attempt.jobs.flatMap((job) => {
          const jobId = yamlJobIdForName(job.name, bindings, workflow);
          return jobId === undefined
            ? []
            : [
                {
                  workflow,
                  jobId,
                  jobName: job.name,
                  runId: run.id,
                  createdAtMs: run.createdAtMs,
                  githubJobId: job.id,
                },
              ];
        });
  const jobs = await mapBounded(candidates, RUN_FETCH_CONCURRENCY, async (job) => ({
    workflow: job.workflow,
    jobId: job.jobId,
    jobName: job.jobName,
    runId: job.runId,
    createdAtMs: job.createdAtMs,
    log: await fetchJobLog(get, repo, job.githubJobId),
  }));
  return {
    createdAtMs: run.createdAtMs,
    bytes: jobs.reduce((sum, job) => sum + (job.log?.length ?? 0), 0),
    jobs,
  };
};

const parseCollectedJobs = (runs: readonly RunLogs[]) =>
  runs.flatMap((run) =>
    run.jobs.map((job) => {
      if (job.log === undefined) {
        return {
          workflow: job.workflow,
          jobId: job.jobId,
          jobName: job.jobName,
          runId: job.runId,
          createdAtMs: job.createdAtMs,
          tests: [],
          incomplete: true,
          capped: false,
        };
      }
      if (job.log.length > MAX_FILE_BYTES) {
        return {
          workflow: job.workflow,
          jobId: job.jobId,
          jobName: job.jobName,
          runId: job.runId,
          createdAtMs: job.createdAtMs,
          tests: [],
          incomplete: true,
          capped: true,
        };
      }
      const parsed = parseSkipJobLog(job.log);
      return {
        workflow: job.workflow,
        jobId: job.jobId,
        jobName: job.jobName,
        runId: job.runId,
        createdAtMs: job.createdAtMs,
        tests: parsed.tests,
        incomplete: parsed.incomplete,
        capped: parsed.capped,
      };
    }),
  );

export type CiSkipReportBuild = {
  readonly report: string;
  readonly body: string;
  readonly neverRan: number;
  readonly unknown: number;
  readonly staleAllowlist: number;
  readonly runs: number;
  readonly bytes: number;
  readonly jobs: number;
  readonly incompleteJobs: number;
  readonly cappedJobs: number;
  readonly incompleteSummaries: readonly string[];
};

export const buildCiSkipReport = async (
  args: readonly string[] = [],
  get: GitHubGet = githubGet,
): Promise<CiSkipReportBuild> => {
  const { windowDays, branch } = optionsFrom(args);
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new CiTimingReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const asOfMs = Math.floor(Date.now() / 1_000) * 1_000;
  const bindings = bunTestBindings(TEST_SELECTIONS);
  const workflows = [...new Set(bindings.map((binding) => binding.workflow))].sort();
  const notes: string[] = [];
  const selected: { workflow: string; run: CiRun }[] = [];
  const workflowRoot = resolve(import.meta.dirname, "../.github/workflows");

  for (const workflow of workflows) {
    const source = await Bun.file(resolve(workflowRoot, workflow)).text();
    const workflowWindow = windowDaysFromCrons(scheduleCrons(source), windowDays);
    if (workflowWindow !== windowDays)
      notes.push(`${workflow} used a ${workflowWindow}-day window because of its schedule.`);
    const collection = await collectCiRuns(get, repo, asOfMs, {
      workflow,
      windowDays: workflowWindow,
      branch,
      status: "success",
      unreadableWindows: [],
    });
    if (collection.unreadable.length > 0) {
      notes.push(
        `${workflow}: omitted ${collection.unreadable.length} run(s) the GitHub API answered 502 for after retries.`,
      );
    }
    for (const run of selectDailySuccessfulMainRuns(collection.runs, {
      asOfMs,
      windowDays: workflowWindow,
      branch,
    })) {
      selected.push({ workflow, run });
    }
  }

  const newestFirst = selected.toSorted((a, b) => b.run.createdAtMs - a.run.createdAtMs);
  const kept: RunLogs[] = [];
  for (const item of newestFirst) {
    const runLogs = await collectRunLogs(get, repo, item.workflow, item.run, bindings);
    const budget = takeRunsWithinBudget(
      [...kept, runLogs].map((run) => ({ createdAtMs: run.createdAtMs, bytes: run.bytes })),
      MAX_TOTAL_BYTES,
    );
    if (budget.omitted) {
      notes.push(
        kept.length === 0
          ? `Log budget of ${MAX_TOTAL_BYTES} bytes reached before any run could be kept.`
          : `Log budget of ${MAX_TOTAL_BYTES} bytes reached; omitted older runs.`,
      );
      break;
    }
    kept.push(runLogs);
  }

  const owners = await ownerBindings();
  const jobs = parseCollectedJobs(kept);
  const model = classifySkippedTests({
    jobs,
    owners,
    expectedSkips: EXPECTED_SKIPS,
    asOfMs,
  });
  const { report, body } = fitSkipReportIssue(model, {
    asOfMs,
    windowDays,
    notes,
    marker: SKIP_REPORT_ISSUE.marker,
  });
  return {
    report,
    body,
    neverRan: model.neverRan.length,
    unknown: model.unknown.length,
    staleAllowlist: model.staleAllowlist.length,
    runs: kept.length,
    bytes: kept.reduce((sum, run) => sum + run.bytes, 0),
    jobs: jobs.length,
    incompleteJobs: jobs.filter((job) => job.incomplete).length,
    cappedJobs: jobs.filter((job) => job.capped).length,
    incompleteSummaries: jobs
      .filter((job) => job.incomplete || job.capped)
      .map(
        (job) =>
          `${job.workflow} ${job.jobName} run ${job.runId} tests=${job.tests.length}${job.capped ? " capped" : ""}${job.incomplete ? " incomplete" : ""}`,
      ),
  };
};

export const publishCiSkipReport = async (args: readonly string[] = []): Promise<void> => {
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new CiTimingReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) throw new CiTimingReportError("GITHUB_STEP_SUMMARY is required.");
  const { report, body } = await buildCiSkipReport(args);
  await appendFile(summary, report);
  if (body.length > GITHUB_ISSUE_BODY_LIMIT) {
    throw new CiTimingReportError("The report exceeds GitHub's issue body limit; see the step summary.");
  }
  const issues = ownedReportIssues(await githubGet(managedIssueListArgs(repo)), SKIP_REPORT_ISSUE);
  if (issues.length > 1)
    throw new CiTimingReportError("Multiple managed CI skip report issues found; reconcile manually.");
  const issue = issues[0];
  if (issue === undefined) {
    await gh(
      ["issue", "create", "--repo", repo, "--title", SKIP_REPORT_ISSUE.title, "--body-file", "-"],
      body,
    );
  } else if (issue.body !== body) {
    await gh(["issue", "edit", String(issue.number), "--repo", repo, "--body-file", "-"], body);
  }
};

const printSkipReport = async (args: readonly string[]): Promise<void> => {
  const built = await buildCiSkipReport(args);
  console.log(built.report);
  console.error(
    [
      `never-ran=${built.neverRan}`,
      `unknown=${built.unknown}`,
      `stale=${built.staleAllowlist}`,
      `runs=${built.runs}`,
      `bytes=${built.bytes}`,
      `jobs=${built.jobs}`,
      `incomplete-jobs=${built.incompleteJobs}`,
      `capped-jobs=${built.cappedJobs}`,
    ].join(" "),
  );
  for (const summary of built.incompleteSummaries.slice(0, 40)) console.error(summary);
  if (built.incompleteSummaries.length > 40)
    console.error(`... ${built.incompleteSummaries.length - 40} more incomplete jobs`);
};

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (optionsFrom(args).print) await printSkipReport(args);
  else await publishCiSkipReport(args);
}
