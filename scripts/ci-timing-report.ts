#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { renderCiTimingReport } from "./ci-timing-render.ts";
import { CiTimingReportError, collectCiRuns } from "./ci-timing-source.ts";
import { gh, githubGet } from "./github-cli.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";

const issueIdentity = { title: "CI timing report", marker: "<!-- lando-ci-timing-report:v1 -->" } as const;

async function publishCiTimingReport(): Promise<void> {
  const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new CiTimingReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) throw new CiTimingReportError("GITHUB_STEP_SUMMARY is required.");

  const asOfMs = Math.floor(Date.now() / 1_000) * 1_000;
  const collection = await collectCiRuns(githubGet, repo, asOfMs);
  const report = renderCiTimingReport(collection, asOfMs);
  await appendFile(summary, report);

  const body = `${issueIdentity.marker}\n${report}`;
  if (body.length > 65_536) {
    throw new CiTimingReportError("The report exceeds GitHub's issue body limit; see the step summary.");
  }
  const issues = ownedReportIssues(await githubGet(managedIssueListArgs(repo)), issueIdentity);
  if (issues.length > 1)
    throw new CiTimingReportError("Multiple managed CI timing issues found; reconcile manually.");
  const issue = issues[0];
  if (issue === undefined) {
    await gh(["issue", "create", "--repo", repo, "--title", issueIdentity.title, "--body-file", "-"], {
      input: body,
    });
  } else if (issue.body !== body) {
    await gh(["issue", "edit", String(issue.number), "--repo", repo, "--body-file", "-"], { input: body });
  }
}

if (import.meta.main) await publishCiTimingReport();
