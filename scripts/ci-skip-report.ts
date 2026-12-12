#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { DEFAULT_WINDOW_DAYS, type ReportScope, skipReportHasFindings } from "./ci-skip-report-data.ts";
import { GITHUB_ISSUE_BODY_LIMIT, renderSkipReport } from "./ci-skip-report-render.ts";
import { type CiSkipReport, buildCiSkipReport } from "./ci-skip-report-source.ts";
import { CiTimingReportError } from "./ci-timing-source.ts";
import { gh, githubGet } from "./github-cli.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";

const issueIdentity = { title: "CI skip report", marker: "<!-- lando-ci-skip-report:v1 -->" } as const;
const usage =
  "Usage: bun run scripts/ci-skip-report.ts [--window-days <n> | --run <run id>] [--print] [--json <path>]";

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
