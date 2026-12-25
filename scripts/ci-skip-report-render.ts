import {
  MAIN_BRANCH,
  type NeverRanTest,
  type ReportScope,
  type ReportedSkip,
  type SkipReportModel,
  type StaleAllowlist,
  type StoppedTest,
  skipReportHasFindings,
} from "./ci-skip-report-data.ts";
import { DAY_MS } from "./ci-timing-source.ts";
import { reportCode } from "./managed-report-issue.ts";

export const GITHUB_ISSUE_BODY_LIMIT = 65_536;

type RenderOptions = {
  readonly repo: string;
  readonly asOfMs: number;
  readonly scope: ReportScope;
  readonly notes: readonly string[];
  /** Set when the findings were narrowed to lines changed since this revision. */
  readonly changedSince?: string | undefined;
};

const source = (repo: string, asOfMs: number, scope: ReportScope): string =>
  "windowDays" in scope
    ? `one \`${MAIN_BRANCH}\` run per day per workflow, ${day(asOfMs - scope.windowDays * DAY_MS)} to ${day(asOfMs)}`
    : "runId" in scope
      ? `[run ${scope.runId}](https://github.com/${repo}/actions/runs/${scope.runId})`
      : reportCode(scope.resultsDir);

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const location = (repo: string, test: ReportedSkip): string => {
  const label = reportCode(test.line === undefined ? test.file : `${test.file}:${test.line}`);
  const anchor = test.line === undefined ? "" : `#L${test.line}`;
  return `[${label}](https://github.com/${repo}/blob/${test.headSha}/${test.file}${anchor})`;
};

const skipLine = (repo: string, test: ReportedSkip): string =>
  `- ${location(repo, test)} ${reportCode(test.name)}; skipped by \`${test.owner}\` in [run ${test.runId}](https://github.com/${repo}/actions/runs/${test.runId})`;

const stoppedLine = (repo: string, test: StoppedTest): string =>
  `${skipLine(repo, test)}; last ran ${day(test.lastRanAtMs)}, skipped on ${test.skippedDays} later days`;

const countTable = (rows: readonly (readonly [string, number])[]): readonly string[] => [
  "| File | Tests |",
  "| --- | ---: |",
  ...rows.map(([file, count]) => `| ${reportCode(file, { table: true })} | ${count} |`),
];

const perFile = (tests: readonly { readonly file: string }[]): readonly (readonly [string, number])[] => {
  const counts = new Map<string, number>();
  for (const test of tests) counts.set(test.file, (counts.get(test.file) ?? 0) + 1);
  return [...counts].toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b));
};

const grouped = (repo: string, tests: readonly NeverRanTest[]): readonly string[] =>
  perFile(tests).flatMap(([file]) => [
    `### ${reportCode(file)}`,
    "",
    ...tests.filter((test) => test.file === file).map((test) => skipLine(repo, test)),
    "",
  ]);

const staleLine = (entry: StaleAllowlist): string => {
  const target =
    entry.name === undefined
      ? reportCode(entry.file)
      : `${reportCode(entry.file)} (${reportCode(entry.name)})`;
  return entry.kind === "unneeded"
    ? `- ${target}; allowlisted, but nothing it covers is skipped more recently than it ran`
    : `- ${target}; allowlisted, but no collected report includes it`;
};

/**
 * `summary` lists every test for the workflow summary. `issue` keeps new and stopped tests
 * in full and counts the backlog per file; `counts` counts every section, for an issue body
 * that would otherwise exceed GitHub's limit.
 */
export const renderSkipReport = (
  model: SkipReportModel,
  mode: "summary" | "issue" | "counts",
  { repo, asOfMs, scope, notes, changedSince }: RenderOptions,
): string => {
  const sections = [
    "# CI skip report",
    "",
    `Bun test results from ${source(repo, asOfMs, scope)}.${changedSince === undefined ? "" : ` Only tests on lines changed since ${reportCode(changedSince)} are listed.`}`,
    "",
  ];
  if (!skipReportHasFindings(model))
    sections.push("Every collected test that was skipped also ran somewhere.", "");
  if (model.stopped.length > 0)
    sections.push(
      `## Stopped running (${model.stopped.length})`,
      "",
      "Ran earlier in the window, then skipped on at least two later days.",
      "",
      ...(mode === "counts"
        ? countTable(perFile(model.stopped))
        : model.stopped.map((test) => stoppedLine(repo, test))),
      "",
    );
  const fresh = model.neverRan.filter((test) => test.isNew);
  if (fresh.length > 0)
    sections.push(
      `## New and never ran (${fresh.length})`,
      "",
      "First reported in the last three days and skipped every time.",
      "",
      ...(mode === "counts" ? countTable(perFile(fresh)) : fresh.map((test) => skipLine(repo, test))),
      "",
    );
  if (model.neverRan.length > 0)
    sections.push(
      `## Never ran (${model.neverRan.length})`,
      "",
      "Skipped in every collected report, and every selection that owns the file reported it.",
      "",
      ...(mode === "summary"
        ? grouped(repo, model.neverRan)
        : [
            ...countTable(perFile(model.neverRan)),
            "",
            "The workflow summary and the `ci-skip-report` artifact list every test.",
            "",
          ]),
    );
  if (model.unknown.length > 0)
    sections.push(
      `## Unknown (${model.unknown.length} files)`,
      "",
      "Skipped and never ran, but a selection that owns the file reported no results for it.",
      "",
      "| File | Tests | Owners without results |",
      "| --- | ---: | --- |",
      ...model.unknown.map(
        ({ file, tests, missing }) =>
          `| ${reportCode(file, { table: true })} | ${tests} | ${missing.map((owner) => `\`${owner}\``).join(", ")} |`,
      ),
      "",
    );
  if (model.staleAllowlist.length > 0)
    sections.push(
      `## Stale allowlist (${model.staleAllowlist.length})`,
      "",
      ...model.staleAllowlist.map(staleLine),
      "",
    );
  if (notes.length > 0) sections.push("## Notes", "", ...notes.map((note) => `- ${note}`), "");
  return sections.join("\n");
};

const commandData = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const commandProperty = (text: string): string =>
  commandData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** GitHub Actions warnings that pin each never-ran test to its line in the pull request diff. */
export const skipAnnotations = (model: SkipReportModel): readonly string[] =>
  model.neverRan.map(
    (test) =>
      `::warning file=${commandProperty(test.file)},line=${test.line ?? 1},title=Test never ran in CI::${commandData(
        `${test.name} was skipped in every job of this run that reported ${test.file}. Give a job that owns the file its prerequisite, or record the skip in EXPECTED_SKIPS in scripts/test-ownership.ts.`,
      )}`,
  );
