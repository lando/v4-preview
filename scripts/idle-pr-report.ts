#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { type Issue, classifyPulls } from "./idle-pr-report-data.ts";
import { IdlePrReportError } from "./idle-pr-report-github.ts";
import { collectPulls } from "./idle-pr-report-source.ts";

const markdownText = (value: string): string =>
  value
    .replace(/\s+/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\|`*_[\]~]/gu, "\\$&");

const issueLink = (issue: Issue, repo: string): string =>
  `[${markdownText(issue.repository === repo ? `#${issue.number}` : `${issue.repository}#${issue.number}`)}](https://github.com/${issue.repository.split("/").map(encodeURIComponent).join("/")}/issues/${issue.number}) (${issue.state.toLowerCase()})`;

function renderMarkdown(report: ReturnType<typeof classifyPulls>, repo: string): string {
  const url = `https://github.com/${repo}`;
  const rows = report.rows.map((row) => {
    const run = "run" in row.ci ? row.ci.run : null;
    const ci = run
      ? `${row.ci.state === "stale" ? "stale: " : ""}[${markdownText(run.conclusion ?? run.status ?? "unknown")} (${run.id})](${url}/actions/runs/${run.id})${row.ci.state === "stale" ? ` at \`${run.headSha}\`` : ""}`
      : row.ci.state;
    const links = [
      ...row.linkedIssues.items.map((issue) => issueLink(issue, repo)),
      ...(row.linkedIssues.state === "unlinked" ? ["no linked issue"] : []),
      ...(row.linkedIssues.state === "unknown" || row.linkedIssues.state === "truncated"
        ? [row.linkedIssues.state]
        : []),
    ];
    const signals = [
      "number" in row.stack
        ? `base PR [#${row.stack.number}](${url}/pull/${row.stack.number}) ${row.stack.state} (${markdownText(row.stack.branch)})`
        : row.stack.state === "unknown"
          ? "stack unknown"
          : "",
      "issue" in row.automation ? `automation failure ${issueLink(row.automation.issue, repo)}` : "",
      row.automation.state === "unknown" ? "automation unknown" : "",
      row.targetCi.state === "likely-fixed-on-target"
        ? `likely fixed on target: [ci ${row.targetCi.success.id}](${url}/actions/runs/${row.targetCi.success.id}) succeeded later at \`${row.targetCi.success.headSha}\``
        : row.targetCi.state === "unknown"
          ? "newer target CI success unknown"
          : "",
      row.targetOverlap === "not-applicable"
        ? ""
        : row.targetOverlap.items.length
          ? `${row.targetOverlap.state === "truncated" ? "at least " : ""}${row.targetOverlap.items.length} overlapping paths: ${row.targetOverlap.items.slice(0, 3).map(markdownText).join(", ")}`
          : row.targetOverlap.state !== "complete"
            ? "path overlap unknown"
            : "",
      ...row.limits.map((limit) => `truncated: ${limit}`),
      ...(row.evidence.timeline === "unknown" ? ["timeline unknown"] : []),
    ].filter(Boolean);
    return `| ${[
      `[#${row.number}](${url}/pull/${row.number}) ${markdownText(row.title)} (${markdownText(row.author ?? "unknown author")}${row.draft ? ", draft" : ""})`,
      row.lastSubstantive === "unknown"
        ? "unknown"
        : row.lastSubstantive === null
          ? `none since opening (${row.openedAt}) · ${row.idle}`
          : `${row.lastSubstantive.kind} ${row.lastSubstantive.at} · ${row.idle}`,
      `${row.baseSyncs.length} two-parent merges${row.baseSyncs[0] ? ` (latest ${row.baseSyncs[0].at})` : ""}; ${row.botTraffic.count} bot events${row.botTraffic.latestAt ? ` (latest ${row.botTraffic.latestAt})` : ""}`,
      `\`${row.headSha}\``,
      `${markdownText(row.baseBranch)}: recorded \`${row.recordedBaseSha}\`; tip ${row.targetSha ? `\`${row.targetSha}\`` : "unknown"}`,
      `${row.behind ?? "unknown"} behind · ${row.mergeability}`,
      `${ci}${row.ci.overdue === true ? "; no completed ci on head after 24h" : row.ci.overdue === "unknown" ? "; 24h status unknown" : ""}`,
      links.join(", "),
      signals.join("; ") || "none observed",
      row.next.text,
    ].join(" | ")} |`;
  });
  return [
    `## Idle PR report: ${repo}`,
    "",
    `As of ${report.asOf}. Idle threshold: ${report.idleDays} days. Open PRs read: ${rows.length}.`,
    ...(report.pullList === "complete"
      ? []
      : [
          report.pullList === "truncated"
            ? "**Truncated:** open PR list capped at 50 (oldest first)."
            : "**Incomplete:** open PR list is unknown.",
        ]),
    "",
    `Read-only triage. See the [PR template](${url}/blob/HEAD/.github/pull_request_template.md) and [Reproduce the problem first](${url}/blob/HEAD/docs/contributing/ci.md#reproduce-the-problem-first). Two-parent merges are shown as base-sync candidates, not counted as new scope. Path overlap compares net changes on both sides of the merge base; it does not prove a conflict or supersession.`,
    "",
    "| PR | Last substantive change | Other timeline activity | Head SHA | Base SHAs | Behind / mergeability | ci workflow | Closing issues | Other signals | Next action |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      format: { type: "string", default: "markdown" },
      "idle-days": { type: "string", default: "3" },
    },
  });
  const format = values.format;
  const idleDays = Number(values["idle-days"]);
  const slug = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY ?? "lando/v4-preview";
  const [owner, repo, rest] = slug.split("/");
  if (!owner || !repo || rest !== undefined || !/^[\w.-]+\/[\w.-]+$/.test(slug)) {
    throw new IdlePrReportError("GH_REPO or GITHUB_REPOSITORY must identify owner/repository.");
  }
  if (format !== "markdown" && format !== "json")
    throw new IdlePrReportError("Use --format=markdown or --format=json.");
  if (!Number.isSafeInteger(idleDays) || idleDays < 1)
    throw new IdlePrReportError("Use --idle-days with a positive integer.");

  const pulls = await collectPulls({ owner, repo, slug });
  const report = classifyPulls(pulls, { asOfMs: Date.now(), idleDays });
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const markdown = renderMarkdown(report, slug);
  if (summary) await appendFile(summary, markdown);
  process.stdout.write(
    format === "json" ? `${JSON.stringify({ repository: slug, ...report }, null, 2)}\n` : markdown,
  );
}

if (import.meta.main) await main();
