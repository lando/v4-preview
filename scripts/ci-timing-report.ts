#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { renderCiTimingReport } from "./ci-timing-render.ts";
import { CiTimingReportError, GitHubUnavailableError, collectCiRuns } from "./ci-timing-source.ts";
import { managedIssueListArgs, ownedReportIssues } from "./managed-report-issue.ts";

const issueIdentity = { title: "CI timing report", marker: "<!-- lando-ci-timing-report:v1 -->" } as const;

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

async function gh(args: readonly string[], input?: string): Promise<string> {
  const child = Bun.spawn(["gh", ...args], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 45_000,
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new GitHubCliError(args.join(" "), code, error);
  return output;
}

// The Actions jobs API returns bursts of 502s that can outlast a second, so back off further.
const RETRY_DELAYS_MS = [400, 800, 1_600, 3_200];

const isBadGateway = (error: unknown): error is GitHubCliError =>
  // `gh api` uses the bare status for non-JSON errors and appends it to JSON messages.
  error instanceof GitHubCliError && /^gh: (?:HTTP 502|.* \(HTTP 502\))$/m.test(error.stderr);

async function githubGet(args: readonly string[]): Promise<string> {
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
}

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
    await gh(["issue", "create", "--repo", repo, "--title", issueIdentity.title, "--body-file", "-"], body);
  } else if (issue.body !== body) {
    await gh(["issue", "edit", String(issue.number), "--repo", repo, "--body-file", "-"], body);
  }
}

if (import.meta.main) await publishCiTimingReport();
