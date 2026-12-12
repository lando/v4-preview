#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import {
  DEFAULT_WINDOW_DAYS,
  GITHUB_ISSUE_BODY_LIMIT,
  type JobBinding,
  MAIN_BRANCH,
  type RunCandidate,
  type SkipReportModel,
  boundJobs,
  classifySkippedTests,
  emptySkipLedger,
  fitSkipReportIssue,
  ownerBindings,
  recordJobLog,
  selectDailyRuns,
  skipReportHasFindings,
} from "./ci-skip-report-data.ts";
import { CiTimingReportError, RUN_FETCH_CONCURRENCY, collectCiRuns, mapBounded } from "./ci-timing-source.ts";
import { gh, githubGet, isHttpStatus } from "./github-cli.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";
import { EXPECTED_SKIPS, collectTestInventory } from "./test-ownership.ts";
import { TEST_SELECTIONS } from "./test-selections.ts";

const issueIdentity = { title: "CI skip report", marker: "<!-- lando-ci-skip-report:v1 -->" } as const;
const usage = "Usage: bun run scripts/ci-skip-report.ts [--window-days <n>] [--print]";

const optionsFrom = (args: readonly string[]) => {
  let windowDays = DEFAULT_WINDOW_DAYS;
  let print = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const option = args[index] ?? "";
    if (seen.has(option)) throw new CiTimingReportError(usage);
    seen.add(option);
    if (option === "--print") print = true;
    else if (option === "--window-days") {
      windowDays = Number(args[++index]);
      if (!Number.isSafeInteger(windowDays) || windowDays < 1)
        throw new CiTimingReportError("--window-days must be a positive integer.");
    } else throw new CiTimingReportError(usage);
  }
  return { windowDays, print };
};

// Expired or deleted logs leave their owners unproven; any other failure stops the report.
const fetchJobLog = async (repo: string, jobId: number): Promise<string | undefined> => {
  try {
    // Bun colors its output, and newer gh refuses to print escape sequences without this flag.
    return await githubGet(
      [
        "api",
        "--allow-escape-sequences",
        "-H",
        "Accept: application/vnd.github.v3.raw",
        `repos/${repo}/actions/jobs/${jobId}/logs`,
      ],
      120_000,
    );
  } catch (error) {
    if (!isHttpStatus(error, [404, 410])) throw error;
    console.error(`Skipping job ${jobId} logs: ${error.message}`);
    return undefined;
  }
};

type CiSkipReport = {
  readonly model: SkipReportModel;
  readonly report: string;
  readonly body: string;
  readonly runs: number;
  readonly unreadableJobs: readonly string[];
};

const buildCiSkipReport = async (repo: string, windowDays: number): Promise<CiSkipReport> => {
  const asOfMs = Math.floor(Date.now() / 1_000) * 1_000;
  const owners = ownerBindings(await collectTestInventory(), TEST_SELECTIONS);
  const bindings = [
    ...new Map(
      [...owners.values()].flat().map((binding): [string, JobBinding] => [JSON.stringify(binding), binding]),
    ).values(),
  ];
  const notes: string[] = [];
  const selected: RunCandidate[] = [];
  for (const workflow of [...new Set(bindings.map((binding) => binding.workflow))].sort()) {
    const { runs, unreadable } = await collectCiRuns(githubGet, repo, asOfMs, {
      workflow,
      windowDays,
      branch: MAIN_BRANCH,
      status: "completed",
      unreadableWindows: [],
    });
    const daily = selectDailyRuns(
      runs.map((run) => ({ workflow, run, jobs: boundJobs(run, workflow, bindings) })),
    );
    selected.push(...daily);
    const jobs = daily.reduce((sum, candidate) => sum + candidate.jobs.length, 0);
    notes.push(
      `\`${workflow}\`: ${daily.length} daily runs, ${jobs} jobs${unreadable.length > 0 ? `; ${unreadable.length} runs the GitHub API kept failing to return were left out` : ""}.`,
    );
  }

  const ledger = emptySkipLedger();
  const jobs = selected.flatMap(({ workflow, run, jobs }) =>
    jobs.map((job) => ({ ...job, workflow, runId: run.id, createdAtMs: run.createdAtMs })),
  );
  // Each log is parsed and dropped as it arrives, so the window is not limited by memory.
  await mapBounded(jobs, RUN_FETCH_CONCURRENCY, async ({ githubJobId, ...job }) =>
    recordJobLog(ledger, job, await fetchJobLog(repo, githubJobId)),
  );
  const model = classifySkippedTests({ ledger, owners, expectedSkips: EXPECTED_SKIPS });
  return {
    model,
    ...fitSkipReportIssue(model, { asOfMs, windowDays, notes, marker: issueIdentity.marker }),
    runs: selected.length,
    unreadableJobs: ledger.jobs
      .filter((job) => job.incomplete || job.capped)
      .map(
        (job) => `${job.workflow} ${job.jobName} run ${job.runId}${job.capped ? " capped" : " incomplete"}`,
      ),
  };
};

const publishCiSkipReport = async (repo: string, summary: string, built: CiSkipReport): Promise<void> => {
  await appendFile(summary, built.report);
  if (built.body.length > GITHUB_ISSUE_BODY_LIMIT) {
    throw new CiTimingReportError("The report exceeds GitHub's issue body limit; see the step summary.");
  }
  const issues = ownedReportIssues(await githubGet(managedIssueListArgs(repo)), issueIdentity);
  if (issues.length > 1)
    throw new CiTimingReportError("Multiple managed CI skip report issues found; reconcile manually.");
  const issue = issues[0];
  const findings = skipReportHasFindings(built.model);
  if (issue === undefined) {
    if (findings)
      await gh(["issue", "create", "--repo", repo, "--title", issueIdentity.title, "--body-file", "-"], {
        input: built.body,
      });
    return;
  }
  if (issue.body !== built.body)
    await gh(["issue", "edit", String(issue.number), "--repo", repo, "--body-file", "-"], {
      input: built.body,
    });
  if (findings && issue.state === "closed")
    await gh(["issue", "reopen", String(issue.number), "--repo", repo]);
  if (!findings && issue.state === "open") await gh(["issue", "close", String(issue.number), "--repo", repo]);
};

if (import.meta.main) {
  const { windowDays, print } = optionsFrom(Bun.argv.slice(2));
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new CiTimingReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const summary = print ? undefined : process.env.GITHUB_STEP_SUMMARY;
  if (!print && !summary) throw new CiTimingReportError("GITHUB_STEP_SUMMARY is required without --print.");
  const built = await buildCiSkipReport(repo, windowDays);
  if (summary === undefined) {
    console.log(built.report);
    const { neverRan, unknown, staleAllowlist } = built.model;
    console.error(
      `never-ran=${neverRan.length} unknown=${unknown.length} stale=${staleAllowlist.length} runs=${built.runs} unreadable-jobs=${built.unreadableJobs.length}`,
    );
    for (const job of built.unreadableJobs) console.error(job);
  } else await publishCiSkipReport(repo, summary, built);
}
