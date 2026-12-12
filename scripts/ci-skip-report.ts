#!/usr/bin/env bun
import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as Schema from "effect/Schema";
import {
  type CollectedRun,
  DEFAULT_WINDOW_DAYS,
  MAIN_BRANCH,
  type SkipReportModel,
  classifySkippedTests,
  emptySkipLedger,
  owningSelections,
  recordReport,
  resultWorkflows,
  selectDailyRuns,
  skipReportHasFindings,
} from "./ci-skip-report-data.ts";
import { GITHUB_ISSUE_BODY_LIMIT, type ReportScope, renderSkipReport } from "./ci-skip-report-render.ts";
import {
  CiTimingReportError,
  DAY_MS,
  GitHubUnavailableError,
  RUN_FETCH_CONCURRENCY,
  listWorkflowRuns,
  mapBounded,
} from "./ci-timing-source.ts";
import { GitHubCliError, gh, githubGet } from "./github-cli.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";
import { EXPECTED_SKIPS, collectTestInventory } from "./test-ownership.ts";
import { TEST_RESULTS_ARTIFACT_PREFIX, parseJUnitReport, resultsOwner } from "./test-results.ts";
import { TEST_SELECTIONS } from "./test-selections.ts";

const issueIdentity = { title: "CI skip report", marker: "<!-- lando-ci-skip-report:v1 -->" } as const;
const usage =
  "Usage: bun run scripts/ci-skip-report.ts [--window-days <n> | --run <run id>] [--print] [--json <path>]";
const DOWNLOAD_CONCURRENCY = 4;

const RunResponse = Schema.Struct({
  id: Schema.Number,
  path: Schema.String,
  created_at: Schema.String,
  head_sha: Schema.String,
});
const ArtifactPages = Schema.Array(
  Schema.Struct({ artifacts: Schema.Array(Schema.Struct({ name: Schema.String, expired: Schema.Boolean })) }),
);

const positiveInteger = (value: string | undefined, option: string): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new CiTimingReportError(`${option} must be a positive integer.`);
  return number;
};

const optionsFrom = (args: readonly string[]) => {
  let scope: ReportScope = { windowDays: DEFAULT_WINDOW_DAYS };
  let print = false;
  let json: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const option = args[index] ?? "";
    if (seen.has(option)) throw new CiTimingReportError(usage);
    seen.add(option);
    if (option === "--print") print = true;
    else if (option === "--window-days" && !seen.has("--run"))
      scope = { windowDays: positiveInteger(args[++index], option) };
    else if (option === "--run" && !seen.has("--window-days"))
      scope = { runId: positiveInteger(args[++index], option) };
    else if (option === "--json") {
      json = args[++index];
      if (!json) throw new CiTimingReportError(usage);
    } else throw new CiTimingReportError(usage);
  }
  // One run's results describe that run, not main, so they never reach the managed issue.
  return { scope, print: print || "runId" in scope, json };
};

const resultArtifacts = async (repo: string, runId: number): Promise<number> =>
  Schema.decodeUnknownSync(ArtifactPages)(
    JSON.parse(
      await githubGet([
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`,
      ]),
    ),
  )
    .flatMap((page) => page.artifacts)
    .filter((artifact) => !artifact.expired && artifact.name.startsWith(TEST_RESULTS_ARTIFACT_PREFIX)).length;

type CiSkipReport = {
  readonly model: SkipReportModel;
  readonly runs: readonly CollectedRun[];
  readonly notes: readonly string[];
  readonly reports: number;
  /** Every listed run and every chosen run's results were read, so a report without findings is trustworthy. */
  readonly complete: boolean;
};

const collectRun = async (repo: string, runId: number): Promise<CollectedRun> => {
  const run = Schema.decodeUnknownSync(RunResponse)(
    JSON.parse(await githubGet(["api", `repos/${repo}/actions/runs/${runId}`])),
  );
  return {
    workflow: basename(run.path),
    id: run.id,
    createdAtMs: Date.parse(run.created_at),
    headSha: run.head_sha,
  };
};

const buildCiSkipReport = async (repo: string, asOfMs: number, scope: ReportScope): Promise<CiSkipReport> => {
  const owners = owningSelections(await collectTestInventory(), TEST_SELECTIONS);
  const notes: string[] = [];
  const runs: CollectedRun[] = "runId" in scope ? [await collectRun(repo, scope.runId)] : [];
  let unlisted = 0;
  const windowDays = "windowDays" in scope ? scope.windowDays : 0;
  for (const workflow of "runId" in scope ? [] : resultWorkflows(TEST_SELECTIONS)) {
    const listed = await listWorkflowRuns(githubGet, repo, {
      workflow,
      fromMs: asOfMs - windowDays * DAY_MS,
      toMs: asOfMs,
      branch: MAIN_BRANCH,
      status: "completed",
    });
    const counted = await mapBounded(listed, RUN_FETCH_CONCURRENCY, async (run) => ({
      run: {
        workflow,
        id: run.id,
        createdAtMs: run.created_at.epochMilliseconds,
        headSha: run.head_sha ?? MAIN_BRANCH,
      },
      artifacts: await resultArtifacts(repo, run.id).catch((error: unknown) => {
        if (!(error instanceof GitHubUnavailableError)) throw error;
        unlisted++;
        return 0;
      }),
    }));
    const daily = selectDailyRuns(counted);
    runs.push(...daily);
    notes.push(`\`${workflow}\`: ${daily.length} daily runs with test results.`);
  }

  const ledger = emptySkipLedger();
  const unread: number[] = [];
  let reports = 0;
  await mapBounded(runs, DOWNLOAD_CONCURRENCY, async (run) => {
    const dir = await mkdtemp(join(tmpdir(), "lando-skip-report-"));
    try {
      await gh(
        [
          "run",
          "download",
          String(run.id),
          "--repo",
          repo,
          "--pattern",
          `${TEST_RESULTS_ARTIFACT_PREFIX}*`,
          "--dir",
          dir,
        ],
        { timeoutMs: 300_000 },
      );
      for (const path of await readdir(dir, { recursive: true })) {
        const owner = resultsOwner(basename(path));
        if (owner === undefined) continue;
        recordReport(ledger, run, owner, parseJUnitReport(await Bun.file(join(dir, path)).text()));
        reports++;
      }
    } catch (error) {
      if (!(error instanceof GitHubCliError)) throw error;
      console.error(`Skipping run ${run.id}: ${error.message}`);
      unread.push(run.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  if (reports === 0)
    throw new CiTimingReportError(
      "runId" in scope
        ? `Run ${scope.runId} has no test results.`
        : "No test results on main in the window; report not published.",
    );
  if (unlisted > 0)
    notes.push(
      `The GitHub API kept failing to list the artifacts of ${unlisted} runs, so they were left out.`,
    );
  if (unread.length > 0)
    notes.push(
      `Results of ${unread.length} runs could not be downloaded (${unread.join(", ")}), so skips in them may be missing.`,
    );
  return {
    model: classifySkippedTests({ ledger, owners, expectedSkips: EXPECTED_SKIPS, asOfMs }),
    runs,
    notes,
    reports,
    complete: unlisted === 0 && unread.length === 0,
  };
};

const publishCiSkipReport = async (
  repo: string,
  summary: string,
  built: CiSkipReport,
  render: (mode: "summary" | "issue" | "counts") => string,
): Promise<void> => {
  await appendFile(summary, render("summary"));
  const body = [render("issue"), render("counts")]
    .map((report) => `${issueIdentity.marker}\n${report}`)
    .find((candidate) => candidate.length <= GITHUB_ISSUE_BODY_LIMIT);
  if (body === undefined)
    throw new CiTimingReportError("The report exceeds GitHub's issue body limit; see the step summary.");
  const issues = ownedReportIssues(await githubGet(managedIssueListArgs(repo)), issueIdentity);
  if (issues.length > 1)
    throw new CiTimingReportError("Multiple managed CI skip report issues found; reconcile manually.");
  const issue = issues[0];
  const findings = skipReportHasFindings(built.model);
  if (issue === undefined) {
    if (findings)
      await gh(["issue", "create", "--repo", repo, "--title", issueIdentity.title, "--body-file", "-"], {
        input: body,
      });
    return;
  }
  if (issue.body !== body)
    await gh(["issue", "edit", String(issue.number), "--repo", repo, "--body-file", "-"], { input: body });
  if (findings && issue.state === "closed")
    await gh(["issue", "reopen", String(issue.number), "--repo", repo]);
  // An outage can hide findings, so only a complete collection may close the issue.
  if (!findings && built.complete && issue.state === "open")
    await gh(["issue", "close", String(issue.number), "--repo", repo]);
};

if (import.meta.main) {
  const { scope, print, json } = optionsFrom(Bun.argv.slice(2));
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new CiTimingReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const summary = print ? undefined : process.env.GITHUB_STEP_SUMMARY;
  if (!print && !summary) throw new CiTimingReportError("GITHUB_STEP_SUMMARY is required without --print.");
  const asOfMs = Math.floor(Date.now() / 1_000) * 1_000;
  const built = await buildCiSkipReport(repo, asOfMs, scope);
  const render = (mode: "summary" | "issue" | "counts") =>
    renderSkipReport(built.model, mode, { repo, asOfMs, scope, notes: built.notes });
  if (json !== undefined)
    await Bun.write(
      json,
      `${JSON.stringify(
        {
          asOf: new Date(asOfMs).toISOString(),
          ...scope,
          complete: built.complete,
          runs: built.runs.map(({ workflow, id, createdAtMs, headSha }) => ({
            workflow,
            id,
            createdAt: new Date(createdAtMs).toISOString(),
            headSha,
          })),
          notes: built.notes,
          ...built.model,
        },
        null,
        2,
      )}\n`,
    );
  if (summary === undefined) {
    console.log(render("summary"));
    const { stopped, neverRan, unknown, staleAllowlist } = built.model;
    console.error(
      `stopped=${stopped.length} never-ran=${neverRan.length} new=${neverRan.filter((test) => test.isNew).length} unknown-files=${unknown.length} stale=${staleAllowlist.length} runs=${built.runs.length} reports=${built.reports} complete=${built.complete}`,
    );
  } else await publishCiSkipReport(repo, summary, built, render);
}
