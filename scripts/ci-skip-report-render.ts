import {
  MAIN_BRANCH,
  type ReportedSkip,
  type SkipReportModel,
  type StaleAllowlist,
  skipReportHasFindings,
} from "./ci-skip-report-data.ts";
import { DAY_MS } from "./ci-timing-source.ts";
import { reportCode } from "./managed-report-issue.ts";

const skipLine = (item: ReportedSkip): string =>
  `- ${reportCode(item.name)}; last skipped by ${reportCode(item.lastJobName)} in run ${item.lastRunId}`;

const renderGroups = (items: readonly ReportedSkip[]): readonly string[] => {
  const groups = new Map<string, ReportedSkip[]>();
  for (const item of items) groups.set(item.file, [...(groups.get(item.file) ?? []), item]);
  return [...groups].flatMap(([file, tests]) => [`### ${reportCode(file)}`, "", ...tests.map(skipLine), ""]);
};

const staleLine = (entry: StaleAllowlist): string => {
  const target =
    entry.name === undefined
      ? reportCode(entry.file)
      : `${reportCode(entry.file)} (${reportCode(entry.name)})`;
  return entry.kind === "unneeded"
    ? `- ${target}; allowlisted, but no case it covers was skipped in every job`
    : `- ${target}; allowlisted, but no collected job reported it`;
};

const renderSkipReport = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes: readonly string[];
    readonly maxNeverRan?: number;
  },
): string => {
  const end = new Date(options.asOfMs).toISOString().slice(0, 10);
  const start = new Date(options.asOfMs - options.windowDays * DAY_MS).toISOString().slice(0, 10);
  const neverRan = model.neverRan.slice(0, options.maxNeverRan);
  const omitted = model.neverRan.length - neverRan.length;
  const notes = [
    ...options.notes,
    ...(omitted > 0
      ? [`Issue body truncated; the workflow summary lists ${omitted} more never-ran tests.`]
      : []),
  ];
  const sections = [
    "# CI skip report",
    "",
    `Bun test results from the successful jobs of one \`${MAIN_BRANCH}\` run per day per workflow, ${start} to ${end}.`,
    "",
  ];
  if (!skipReportHasFindings(model))
    sections.push("No test was skipped in every collected job that reached it.", "");
  if (model.neverRan.length > 0) {
    sections.push(
      `## Never ran (${model.neverRan.length})`,
      "",
      "Skipped in every collected job that reached them, with no pass or fail.",
      "",
      ...renderGroups(neverRan),
    );
  }
  if (model.unknown.length > 0) {
    sections.push(
      `## Unknown (${model.unknown.length})`,
      "",
      "Skipped and never ran, but a job that owns the file was not collected, or its log was unreadable or incomplete.",
      "",
      ...renderGroups(model.unknown),
    );
  }
  if (model.staleAllowlist.length > 0) {
    sections.push(
      `## Stale allowlist (${model.staleAllowlist.length})`,
      "",
      ...model.staleAllowlist.map(staleLine),
      "",
    );
  }
  if (notes.length > 0) sections.push("## Notes", "", ...notes.map((note) => `- ${note}`), "");
  return sections.join("\n");
};

export const GITHUB_ISSUE_BODY_LIMIT = 65_536;

/** Renders the full report for the workflow summary and a never-ran-truncated copy that fits an issue body. */
export const fitSkipReportIssue = (
  model: SkipReportModel,
  options: {
    readonly asOfMs: number;
    readonly windowDays: number;
    readonly notes: readonly string[];
    readonly marker: string;
    readonly limit?: number;
  },
): { readonly report: string; readonly body: string } => {
  const limit = options.limit ?? GITHUB_ISSUE_BODY_LIMIT;
  const report = renderSkipReport(model, options);
  let body = `${options.marker}\n${report}`;
  for (let maxNeverRan = model.neverRan.length; body.length > limit && maxNeverRan > 0; ) {
    maxNeverRan = Math.floor(maxNeverRan / 2);
    body = `${options.marker}\n${renderSkipReport(model, { ...options, maxNeverRan })}`;
  }
  return { report, body };
};
