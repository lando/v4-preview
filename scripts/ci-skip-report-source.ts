import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as Schema from "effect/Schema";
import {
  type CollectedRun,
  MAIN_BRANCH,
  type ReportScope,
  type SkipReportModel,
  classifySkippedTests,
  emptySkipLedger,
  owningSelections,
  recordReport,
  resultWorkflows,
  selectDailyRuns,
} from "./ci-skip-report-data.ts";
import {
  CiTimingReportError,
  DAY_MS,
  GitHubUnavailableError,
  RUN_FETCH_CONCURRENCY,
  listWorkflowRuns,
  mapBounded,
} from "./ci-timing-source.ts";
import { GitHubCliError, gh, githubGet } from "./github-cli.ts";
import { EXPECTED_SKIPS, collectTestInventory } from "./test-ownership.ts";
import { TEST_RESULTS_ARTIFACT_PREFIX, parseJUnitReport, resultsOwner } from "./test-results.ts";
import { TEST_SELECTIONS } from "./test-selections.ts";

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

export type CiSkipReport = {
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

/** Reports read from disk describe the checked-out commit, or the current Actions run. */
const localRun = (asOfMs: number): CollectedRun => ({
  workflow: "local",
  id: Number(process.env.GITHUB_RUN_ID ?? 0),
  createdAtMs: asOfMs,
  headSha: process.env.GITHUB_SHA ?? "HEAD",
});

const collectDailyRuns = async (repo: string, asOfMs: number, windowDays: number) => {
  const runs: CollectedRun[] = [];
  const notes: string[] = [];
  let unlisted = 0;
  for (const workflow of resultWorkflows(TEST_SELECTIONS)) {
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
  if (unlisted > 0)
    notes.push(
      `The GitHub API kept failing to list the artifacts of ${unlisted} runs, so they were left out.`,
    );
  return { runs, notes, complete: unlisted === 0 };
};

export const buildCiSkipReport = async (
  repo: string,
  asOfMs: number,
  scope: ReportScope,
): Promise<CiSkipReport> => {
  const owners = owningSelections(await collectTestInventory(), TEST_SELECTIONS);
  const { runs, notes, complete } =
    "windowDays" in scope
      ? await collectDailyRuns(repo, asOfMs, scope.windowDays)
      : {
          runs: ["runId" in scope ? await collectRun(repo, scope.runId) : localRun(asOfMs)],
          notes: [],
          complete: true,
        };

  const ledger = emptySkipLedger();
  const unread: number[] = [];
  let reports = 0;
  const readReports = async (dir: string, run: CollectedRun): Promise<void> => {
    for (const path of await readdir(dir, { recursive: true })) {
      const owner = resultsOwner(basename(path));
      if (owner === undefined) continue;
      recordReport(ledger, run, owner, parseJUnitReport(await Bun.file(join(dir, path)).text()));
      reports++;
    }
  };
  if ("resultsDir" in scope) await readReports(scope.resultsDir, runs[0] as CollectedRun);
  else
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
        await readReports(dir, run);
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
      "windowDays" in scope
        ? "No test results on main in the window; report not published."
        : `${"runId" in scope ? `Run ${scope.runId}` : scope.resultsDir} has no test results.`,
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
    complete: complete && unread.length === 0,
  };
};
