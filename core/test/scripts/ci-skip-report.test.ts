import { expect, test } from "bun:test";
import { jobLogApiArgs } from "../../../scripts/../../scripts/ci-skip-report.ts";
import {
  type ExpectedSkip,
  type JobBinding,
  type SkipReportJobResult,
  bunTestBindings,
  classifySkippedTests,
  fitSkipReportIssue,
  jobNameMatches,
  parseSkipJobLog,
  renderSkipReport,
  scheduleCrons,
  selectDailySuccessfulMainRuns,
  takeRunsWithinBudget,
  windowDaysFromCron,
  yamlJobIdForName,
} from "../../../scripts/../../scripts/ci-skip-report-data.ts";
import { DAY_MS } from "../../../scripts/ci-timing-source.ts";

const file = "core/test/demo.test.ts";
const other = "core/test/other.test.ts";
const owners = new Map<string, readonly JobBinding[]>([
  [file, [{ workflow: "ci.yml", job: "unit-tests-linux-x64-shard" }]],
  [other, [{ workflow: "ci.yml", job: "unit-tests-linux-x64-shard" }]],
]);

const job = (
  tests: SkipReportJobResult["tests"],
  overrides: Partial<SkipReportJobResult> = {},
): SkipReportJobResult => ({
  workflow: "ci.yml",
  jobId: "unit-tests-linux-x64-shard",
  jobName: "unit-tests-linux-x64-shard (1)",
  runId: 10,
  createdAtMs: 1_000,
  incomplete: false,
  capped: false,
  tests,
  ...overrides,
});

const skipped = (name: string, skipReason?: string, path = file) => ({
  file: path,
  name,
  status: "skip" as const,
  durationMs: undefined,
  ...(skipReason === undefined ? {} : { skipReason }),
});

const passed = (name: string, path = file) => ({
  file: path,
  name,
  status: "pass" as const,
  durationMs: 1,
});

test("job log fetches allow terminal escape sequences from bun output", () => {
  expect(jobLogApiArgs("lando/v4-preview", 1)).toContain("--allow-escape-sequences");
});

test("never-ran requires a skip, no pass or fail, and complete owning jobs", () => {
  const neverRan = classifySkippedTests({
    jobs: [job([skipped("always skipped", "env gate")])],
    owners,
  });
  expect(neverRan.neverRan).toEqual([
    {
      file,
      name: "always skipped",
      reason: "env gate",
      lastJobName: "unit-tests-linux-x64-shard (1)",
      lastRunId: 10,
      lastCreatedAtMs: 1_000,
    },
  ]);
  expect(neverRan.unknown).toEqual([]);

  const ranElsewhere = classifySkippedTests({
    jobs: [
      job([skipped("platform > windows only")]),
      job([passed("platform > windows only")], {
        jobId: "unit-tests-linux-x64-shard",
        jobName: "unit-tests-linux-x64-shard (2)",
        runId: 11,
        createdAtMs: 2_000,
      }),
    ],
    owners,
  });
  expect(ranElsewhere.neverRan).toEqual([]);
  expect(ranElsewhere.unknown).toEqual([]);
});

test("tests that never appear stay out of the skip report", () => {
  const result = classifySkippedTests({
    jobs: [job([passed("ran")])],
    owners,
  });
  expect(result).toEqual({ neverRan: [], unknown: [], staleAllowlist: [] });
});

test("unknown when an owning job parse is incomplete or capped", () => {
  const incomplete = classifySkippedTests({
    jobs: [
      job([skipped("maybe skipped")]),
      job([], { jobName: "unit-tests-linux-x64-shard (2)", runId: 11, incomplete: true }),
    ],
    owners,
  });
  expect(incomplete.neverRan).toEqual([]);
  expect(incomplete.unknown.map(({ name }) => name)).toEqual(["maybe skipped"]);

  const capped = classifySkippedTests({
    jobs: [job([skipped("capped skip")], { capped: true })],
    owners,
  });
  expect(capped.neverRan).toEqual([]);
  expect(capped.unknown.map(({ name }) => name)).toEqual(["capped skip"]);

  const missingOwner = classifySkippedTests({
    jobs: [job([skipped("uncovered")], { workflow: "nightly.yml", jobId: "other" })],
    owners,
  });
  expect(missingOwner.neverRan).toEqual([]);
  expect(missingOwner.unknown.map(({ name }) => name)).toEqual(["uncovered"]);
});

test("duplicate leaf names in one file are distinct by full printed name", () => {
  const result = classifySkippedTests({
    jobs: [job([skipped("group a > leaf"), skipped("group b > leaf"), passed("group b > leaf")])],
    owners,
  });
  expect(result.neverRan.map(({ name }) => name)).toEqual(["group a > leaf"]);
  expect(result.unknown).toEqual([]);

  const both = classifySkippedTests({
    jobs: [job([skipped("group a > leaf"), skipped("group b > leaf")])],
    owners,
  });
  expect(both.neverRan.map(({ name }) => name)).toEqual(["group a > leaf", "group b > leaf"]);
});

test("file-level allowlist suppresses every never-ran test in that file", () => {
  const expectedSkips: readonly ExpectedSkip[] = [{ file, reason: "whole file is opt-in" }];
  const result = classifySkippedTests({
    jobs: [job([skipped("one"), skipped("two"), skipped("other file", undefined, other)])],
    owners,
    expectedSkips,
  });
  expect(result.neverRan.map(({ file: path, name }) => [path, name])).toEqual([[other, "other file"]]);
  expect(result.staleAllowlist).toEqual([]);
});

test("stale allowlist flags entries that ran or did not appear", () => {
  const expectedSkips: readonly ExpectedSkip[] = [
    { file, name: "still skipped", reason: "ok" },
    { file, name: "now runs", reason: "stale ran" },
    { file, name: "gone", reason: "stale absent" },
    { file: other, reason: "file-level ran" },
  ];
  const result = classifySkippedTests({
    jobs: [
      job([
        skipped("still skipped"),
        passed("now runs"),
        skipped("other skip", undefined, other),
        passed("other pass", other),
      ]),
    ],
    owners,
    expectedSkips,
  });
  expect(result.neverRan.map(({ name }) => name)).toEqual([]);
  expect(result.staleAllowlist).toEqual([
    { file, name: "gone", reason: "stale absent", kind: "absent" },
    { file, name: "now runs", reason: "stale ran", kind: "ran" },
    { file: other, name: undefined, reason: "file-level ran", kind: "ran" },
  ]);
});

test("budget fallback keeps newest runs that fit and notes the rest", () => {
  const runs = [
    { createdAtMs: 3_000, bytes: 40 },
    { createdAtMs: 2_000, bytes: 40 },
    { createdAtMs: 1_000, bytes: 40 },
  ];
  expect(takeRunsWithinBudget(runs, 80)).toEqual({
    kept: [
      { createdAtMs: 3_000, bytes: 40 },
      { createdAtMs: 2_000, bytes: 40 },
    ],
    omitted: true,
  });
  expect(takeRunsWithinBudget(runs, 120)).toEqual({ kept: runs, omitted: false });
  expect(takeRunsWithinBudget(runs, 30)).toEqual({ kept: [], omitted: true });
});

test("parseSkipJobLog treats skip recap as complete and skips oversized names", () => {
  const recap = [
    "bun test v1.4.3",
    `::group::${file}:`,
    "(skip) gated # env gate",
    "::endgroup::",
    "1 tests skipped:",
    "(skip) gated",
    " 1 skip",
    "Ran 1 test across 1 file. [1ms]",
  ].join("\n");
  expect(parseSkipJobLog(recap)).toEqual({
    tests: [{ file, name: "gated", status: "skip", durationMs: undefined, skipReason: "env gate" }],
    incomplete: false,
    capped: false,
  });
  const huge = "x".repeat(3000);
  expect(
    parseSkipJobLog(
      [
        "bun test v1.4.3",
        `${file}:`,
        `(pass) ${huge} [1ms]`,
        "(skip) gated",
        "Ran 2 tests across 1 file. [1ms]",
      ].join("\n"),
    ),
  ).toEqual({
    tests: [{ file, name: "gated", status: "skip", durationMs: undefined }],
    incomplete: false,
    capped: false,
  });
});

test("parseSkipJobLog keeps skip reasons and stops at the match cap", () => {
  const log = [
    "bun test v1.4.3",
    `${file}:`,
    "(skip) group a > leaf # win32 only",
    "(skip) group b > leaf",
    "(pass) ran [1ms]",
    "Ran 3 tests across 1 file. [1ms]",
  ].join("\n");
  expect(parseSkipJobLog(log)).toEqual({
    tests: [
      { file, name: "group a > leaf", status: "skip", durationMs: undefined, skipReason: "win32 only" },
      { file, name: "group b > leaf", status: "skip", durationMs: undefined },
      { file, name: "ran", status: "pass", durationMs: 1 },
    ],
    incomplete: false,
    capped: false,
  });
  const dense = [
    "bun test v1.4.3",
    `${file}:`,
    "(skip) first",
    "(skip) second",
    "Ran 2 tests across 1 file. [1ms]",
  ].join("\n");
  expect(parseSkipJobLog(dense, 1)).toEqual({
    tests: [{ file, name: "first", status: "skip", durationMs: undefined }],
    incomplete: true,
    capped: true,
  });
});

test("selects one successful main run per UTC day", () => {
  const asOfMs = Date.parse("2026-12-07T12:00:00Z");
  const run = (
    id: number,
    createdAt: string,
    overrides: { readonly conclusion?: string | null; readonly headBranch?: string } = {},
  ) => ({
    id,
    createdAtMs: Date.parse(createdAt),
    headBranch: "main",
    conclusion: "success" as const,
    attempts: [],
    ...overrides,
  });
  const selected = selectDailySuccessfulMainRuns(
    [
      run(1, "2026-12-07T11:00:00Z"),
      run(2, "2026-12-07T08:00:00Z"),
      run(3, "2026-12-06T09:00:00Z"),
      run(4, "2026-12-06T09:00:00Z", { conclusion: "failure" }),
      run(5, "2026-12-05T09:00:00Z", { headBranch: "pr" }),
      run(6, "2026-11-20T09:00:00Z"),
    ],
    { asOfMs, windowDays: 14 },
  );
  expect(selected.map(({ id }) => id)).toEqual([1, 3]);
});

test("weekly cron legs use a longer window than the default", () => {
  expect(windowDaysFromCron("41 5 * * *")).toBe(14);
  expect(windowDaysFromCron("0 8 * * 1")).toBe(21);
  expect(windowDaysFromCron("0 8 1 * *")).toBe(62);
  expect(scheduleCrons("on:\n  schedule:\n    - cron: '0 8 * * 1'\n")).toEqual(["0 8 * * 1"]);
});

test("job names match workflow ids without treating a longer id as a prefix", () => {
  expect(jobNameMatches("unit-tests-linux-x64-shard (1, ubuntu-26.04)", "unit-tests-linux-x64-shard")).toBe(
    true,
  );
  expect(jobNameMatches("static-checks-platform", "static-checks-platform")).toBe(true);
  expect(jobNameMatches("build-linux-x64-extra", "build-linux-x64")).toBe(false);
  expect(
    yamlJobIdForName(
      "unit-tests-linux-x64-shard (1)",
      bunTestBindings([{ jobs: [{ workflow: "ci.yml", job: "library-and-recipe-tests" }] }]),
      "ci.yml",
    ),
  ).toBe("unit-tests-linux-x64-shard");
});

test("stale ran uses the allowlist entry window, not the collection window", () => {
  const asOfMs = 14 * DAY_MS;
  const expectedSkips: readonly ExpectedSkip[] = [
    { file, name: "recently skipped", reason: "platform", windowDays: 7 },
  ];
  const olderPass = classifySkippedTests({
    jobs: [
      job([passed("recently skipped")], { createdAtMs: asOfMs - 10 * DAY_MS, runId: 1 }),
      job([skipped("recently skipped")], { createdAtMs: asOfMs - 2 * DAY_MS, runId: 2 }),
    ],
    owners,
    expectedSkips,
    asOfMs,
  });
  expect(olderPass.staleAllowlist).toEqual([]);
  expect(olderPass.neverRan.map(({ name }) => name)).toEqual([]);

  const ranInWindow = classifySkippedTests({
    jobs: [job([passed("recently skipped")], { createdAtMs: asOfMs - 2 * DAY_MS, runId: 2 })],
    owners,
    expectedSkips,
    asOfMs,
  });
  expect(ranInWindow.staleAllowlist).toEqual([
    { file, name: "recently skipped", reason: "platform", kind: "ran" },
  ]);

  const absentInWindow = classifySkippedTests({
    jobs: [job([skipped("recently skipped")], { createdAtMs: asOfMs - 10 * DAY_MS, runId: 1 })],
    owners,
    expectedSkips,
    asOfMs,
  });
  expect(absentInWindow.staleAllowlist).toEqual([
    { file, name: "recently skipped", reason: "platform", kind: "absent" },
  ]);
});

test("empty findings render a cleared report body", () => {
  const asOfMs = Date.parse("2026-12-07T00:00:00Z");
  expect(
    renderSkipReport({ neverRan: [], unknown: [], staleAllowlist: [] }, { asOfMs, windowDays: 14 }),
  ).toContain("No tests were skipped in every collected job that reached them.");
  const populated = classifySkippedTests({
    jobs: [job([skipped("always skipped", "env gate")])],
    owners,
  });
  const rendered = renderSkipReport(populated, {
    asOfMs,
    windowDays: 14,
    notes: [`Log budget reached; omitted runs on or before ${new Date(asOfMs - DAY_MS).toISOString()}.`],
  });
  expect(rendered).toContain("## Never ran (1)");
  expect(rendered).toContain("### `core/test/demo.test.ts`");
  expect(rendered).toContain("`always skipped`");
  expect(rendered).toContain("skipped (`env gate`)");
  expect(rendered).toContain("## Notes");
});

test("issue shrinking keeps the full never-ran list for the step summary", () => {
  const asOfMs = Date.parse("2026-12-07T00:00:00Z");
  const marker = "<!-- lando-ci-skip-report:v1 -->";
  const jobs = [
    job(
      Array.from({ length: 40 }, (_, index) => skipped(`always skipped ${String(index).padStart(2, "0")}`)),
    ),
  ];
  const model = classifySkippedTests({ jobs, owners });
  const { report, body } = fitSkipReportIssue(model, {
    asOfMs,
    windowDays: 14,
    marker,
    limit: 1_200,
  });
  expect(report).toContain("`always skipped 39`");
  expect(report).not.toContain("are in the step summary");
  expect(body.startsWith(`${marker}\n`)).toBe(true);
  expect(body.length).toBeLessThanOrEqual(1_200);
  expect(body).toContain("are in the step summary");
  expect(body).not.toContain("`always skipped 39`");
});

test("rendered report contains no em dash", () => {
  const asOfMs = Date.parse("2026-12-07T00:00:00Z");
  const model = classifySkippedTests({
    jobs: [
      job([skipped("always skipped", "env gate"), skipped("no reason")]),
      job([passed("now runs")], { runId: 11, createdAtMs: 2_000 }),
    ],
    owners,
    expectedSkips: [
      { file, name: "now runs", reason: "stale ran" },
      { file, name: "gone", reason: "stale absent" },
    ],
  });
  const rendered = renderSkipReport(model, { asOfMs, windowDays: 14 });
  expect(rendered).toContain("## Never ran (2)");
  expect(rendered).toContain("## Stale allowlist (2)");
  expect(rendered).not.toContain("\u2014");
});
