import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type CollectedRun,
  type ExpectedSkip,
  classifySkippedTests,
  emptySkipLedger,
  owningSelections,
  recordReport,
  selectDailyRuns,
} from "../../../scripts/ci-skip-report-data.ts";
import { renderSkipReport } from "../../../scripts/ci-skip-report-render.ts";
import { DAY_MS } from "../../../scripts/ci-timing-source.ts";
import type { ReportedTest, TestOutcome } from "../../../scripts/test-results.ts";

const file = "core/test/demo.test.ts";
const other = "core/test/other.test.ts";
const owners = new Map<string, readonly string[]>([
  [file, ["unit"]],
  [other, ["unit", "nightly-tier"]],
]);
const asOfMs = Date.parse("2026-12-10T12:00:00Z");

const run = (daysAgo: number, id = 100 - daysAgo): CollectedRun => ({
  workflow: "ci.yml",
  id,
  createdAtMs: asOfMs - daysAgo * DAY_MS,
  headSha: `sha${id}`,
});
const result = (name: string, status: TestOutcome, path = file, line = 7): ReportedTest => ({
  file: path,
  name,
  line,
  status,
});

const classify = (
  reports: readonly (readonly [CollectedRun, string, readonly ReportedTest[]])[],
  expectedSkips: readonly ExpectedSkip[] = [],
) => {
  const ledger = emptySkipLedger();
  for (const [collected, owner, tests] of reports) recordReport(ledger, collected, owner, tests);
  return classifySkippedTests({ ledger, owners, expectedSkips, asOfMs });
};

test("a test skipped in every report is never-ran; a pass anywhere clears it", () => {
  const model = classify([
    [run(2), "unit", [result("windows only", "skip"), result("gated", "skip"), result("runs", "pass")]],
    [run(1), "unit", [result("windows only", "skip"), result("gated", "pass")]],
  ]);
  expect(model.neverRan).toEqual([
    { file, name: "windows only", line: 7, owner: "unit", runId: 99, headSha: "sha99", isNew: false },
  ]);
  expect(model.stopped).toEqual([]);
  expect(model.unknown).toEqual([]);
});

test("a skip is unproven until every owning selection reported the file, and unowned files are ignored", () => {
  const model = classify([
    [
      run(1),
      "unit",
      [result("needs nightly", "skip", other), result("e2e", "skip", "test/scenarios/generated/x.test.ts")],
    ],
  ]);
  expect(model.neverRan).toEqual([]);
  expect(model.unknown).toEqual([{ file: other, tests: 1, missing: ["nightly-tier"] }]);
  const proven = classify([
    [run(1), "unit", [result("needs nightly", "skip", other)]],
    [run(1, 50), "nightly-tier", [result("needs nightly", "skip", other)]],
  ]);
  expect(proven.neverRan.map(({ name }) => name)).toEqual(["needs nightly"]);
});

test("a test that ran and then was skipped on two later days stopped running", () => {
  const model = classify([
    [run(5), "unit", [result("regressed", "pass"), result("blip", "pass"), result("skipped once", "pass")]],
    [run(4), "unit", [result("regressed", "skip"), result("blip", "skip"), result("skipped once", "skip")]],
    [run(3), "unit", [result("regressed", "skip"), result("blip", "pass")]],
  ]);
  expect(model.stopped).toEqual([
    {
      file,
      name: "regressed",
      line: 7,
      owner: "unit",
      runId: 97,
      headSha: "sha97",
      lastRanAtMs: asOfMs - 5 * DAY_MS,
      skippedDays: 2,
    },
  ]);
  expect(model.neverRan).toEqual([]);
});

test("a never-ran test is new only when its owner was already reporting before it appeared", () => {
  const model = classify([
    [run(10), "unit", [result("old", "skip")]],
    [run(1), "unit", [result("old", "skip"), result("added", "skip")]],
  ]);
  expect(model.neverRan.map(({ name, isNew }) => [name, isNew])).toEqual([
    ["added", true],
    ["old", false],
  ]);
  const firstDay = classify([[run(1), "unit", [result("everything", "skip")]]]);
  expect(firstDay.neverRan.map(({ isNew }) => isNew)).toEqual([false]);
});

test("allowlisted skips leave the report, and entries that excuse nothing or vanished are stale", () => {
  const third = "core/test/third.test.ts";
  const ledger = emptySkipLedger();
  recordReport(ledger, run(1), "unit", [
    result("still skipped", "skip"),
    result("now runs", "pass"),
    result("opt-in", "skip", other),
    result("always runs", "pass", other),
    result("runs", "pass", third),
  ]);
  recordReport(ledger, run(1, 50), "nightly-tier", [result("opt-in", "skip", other)]);
  const model = classifySkippedTests({
    ledger,
    owners: new Map([...owners, [third, ["unit"]]]),
    expectedSkips: [
      { file, name: "still skipped", reason: "needs a Windows host" },
      { file, name: "now runs", reason: "fixed" },
      { file, name: "renamed", reason: "gone" },
      { file: other, reason: "opt-in cases beside cases that always run" },
      { file: third, reason: "every case runs now" },
    ],
    asOfMs,
  });
  expect(model.neverRan).toEqual([]);
  expect(model.staleAllowlist).toEqual([
    { file, name: "now runs", kind: "unneeded" },
    { file, name: "renamed", kind: "absent" },
    { file: third, name: undefined, kind: "unneeded" },
  ]);
});

test("files are owned by unit and Bun selections, not Go builders, manual gaps, or matrix checks", () => {
  const owned = owningSelections(
    [
      { path: "a.test.ts", owners: ["live", "unit"] },
      { path: "b.go", owners: ["helper"] },
      { path: "c.integration.test.ts", owners: ["manual"] },
      { path: "d.integration.test.ts", owners: ["provider-matrix-check"] },
    ],
    [
      { id: "live", jobs: [{ workflow: "nightly.yml" }] },
      { id: "helper", runner: "go", jobs: [{ workflow: "ci.yml" }] },
    ],
  );
  expect([...owned]).toEqual([["a.test.ts", ["live", "unit"]]]);
});

test("each UTC day keeps the run with the most result artifacts, newest on a tie", () => {
  const at = (id: number, createdAt: string, artifacts: number) => ({
    run: { id, createdAtMs: Date.parse(createdAt) },
    artifacts,
  });
  const selected = selectDailyRuns([
    at(1, "2026-12-07T23:00:00Z", 2),
    at(2, "2026-12-07T08:00:00Z", 5),
    at(3, "2026-12-06T09:00:00Z", 3),
    at(4, "2026-12-06T10:00:00Z", 3),
    at(5, "2026-12-05T10:00:00Z", 0),
  ]);
  expect(selected.map(({ id }) => id)).toEqual([2, 4]);
});

test("the issue counts the backlog per file while the summary lists every test", () => {
  const model = classify([
    [run(1), "unit", [result("one", "skip"), result("two", "skip"), result("three", "skip", other)]],
    [run(1, 50), "nightly-tier", [result("three", "skip", other)]],
  ]);
  const options = { repo: "owner/repo", asOfMs, scope: { windowDays: 14 }, notes: [] };
  const issue = renderSkipReport(model, "issue", options);
  expect(issue).toContain("| `core/test/demo.test.ts` | 2 |");
  expect(issue).not.toContain("`one`");
  const summary = renderSkipReport(model, "summary", options);
  expect(summary).toContain(
    "[`core/test/demo.test.ts:7`](https://github.com/owner/repo/blob/sha99/core/test/demo.test.ts#L7) `one`",
  );
});

const issueMarker = "<!-- lando-ci-skip-report:v1 -->";
const ownedFile = "core/test/scripts/ci-skip-report.test.ts";
const junit = (cases: readonly (readonly [string, TestOutcome])[]) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites name="bun test">',
    `  <testsuite name="${ownedFile}" file="${ownedFile}">`,
    ...cases.map(([name, status]) =>
      status === "pass"
        ? `    <testcase name="${name}" classname="" file="${ownedFile}" line="3" />`
        : `    <testcase name="${name}" classname="" file="${ownedFile}" line="3"><skipped /></testcase>`,
    ),
    "  </testsuite>",
    "</testsuites>",
  ].join("\n");

/** `results` maps a run ID to its unit report; a missing entry makes its download fail. */
async function runSkipReport(input: {
  readonly results: Readonly<Record<number, string>>;
  readonly issues: readonly object[];
  readonly args?: readonly string[];
}) {
  const root = await mkdtemp(join(tmpdir(), "ci-skip-report-"));
  try {
    const artifacts = [
      { artifacts: [{ name: "test-results-unit-tests-linux-x64-shard-0", expired: false }] },
    ];
    const routes = {
      "repos/owner/repo/actions/workflows/ci.yml/runs": [
        {
          total_count: 2,
          workflow_runs: [7, 8].map((id, daysAgo) => ({
            id,
            created_at: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
            run_attempt: 1,
            conclusion: "failure",
            head_sha: "abc",
          })),
        },
      ],
      "repos/owner/repo/actions/runs/7": {
        id: 7,
        path: ".github/workflows/ci.yml",
        created_at: new Date().toISOString(),
        head_sha: "abc",
      },
      "repos/owner/repo/actions/runs/7/artifacts": artifacts,
      "repos/owner/repo/actions/runs/8/artifacts": artifacts,
      "repos/owner/repo/issues": [input.issues],
    };
    const gh = join(root, "gh");
    await Bun.write(
      gh,
      `#!${process.execPath}
const { appendFileSync, mkdirSync, writeFileSync } = await import("node:fs");
const args = process.argv.slice(2);
const input = await new Response(Bun.stdin.stream()).text();
appendFileSync("calls.jsonl", JSON.stringify({ args, input }) + "\\n");
if (args[0] === "issue") process.exit(0);
if (args[0] === "run") {
  const results = ${JSON.stringify(input.results)}[args[2]];
  if (results === undefined) {
    process.stderr.write("error downloading test-results-unit-tests-linux-x64-shard-0\\n");
    process.exit(1);
  }
  const dir = args[args.indexOf("--dir") + 1] + "/test-results-unit-tests-linux-x64-shard-0";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/unit.xml", results);
  process.exit(0);
}
const key = args.at(-1).split("?")[0];
const routes = await Bun.file("routes.json").json();
const reply = routes[key] ?? (key.endsWith("/runs") ? [{ total_count: 0, workflow_runs: [] }] : undefined);
if (reply === undefined) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(reply));
`,
    );
    await chmod(gh, 0o755);
    await Bun.write(join(root, "routes.json"), JSON.stringify(routes));
    await Bun.write(join(root, "calls.jsonl"), "");
    const summary = join(root, "summary.md");
    const child = Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dirname, "../../../scripts/ci-skip-report.ts"),
        ...(input.args ?? []),
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          GH_REPO: "owner/repo",
          GITHUB_STEP_SUMMARY: summary,
        },
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const calls = (await Bun.file(join(root, "calls.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { readonly args: readonly string[]; readonly input: string });
    return {
      code,
      stdout,
      stderr,
      summary: (await Bun.file(summary).exists()) ? await Bun.file(summary).text() : "",
      writes: calls
        .filter(({ args }) => args[0] === "issue")
        .map(({ args, input }) => ({ verb: args[1], input })),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const openIssue = {
  number: 5,
  title: "CI skip report",
  body: `${issueMarker}\nold findings`,
  state: "open",
  user: { login: "github-actions[bot]" },
};

test("publishing opens the managed issue for a never-ran test from failed runs' results", async () => {
  const skipped = junit([
    ["runs", "pass"],
    ["needs a Windows host", "skip"],
  ]);
  const result = await runSkipReport({ results: { 7: skipped, 8: skipped }, issues: [] });
  expect(result.code, result.stderr).toBe(0);
  expect(result.summary).toContain("`needs a Windows host`");
  expect(result.writes).toEqual([{ verb: "create", input: expect.stringContaining("## Never ran (1)") }]);
  expect(result.writes[0]?.input.startsWith(`${issueMarker}\n`)).toBe(true);
});

test("publishing a clean report updates and closes the open managed issue", async () => {
  const clean = junit([["runs", "pass"]]);
  const result = await runSkipReport({ results: { 7: clean, 8: clean }, issues: [openIssue] });
  expect(result.code, result.stderr).toBe(0);
  expect(result.writes.map(({ verb }) => verb)).toEqual(["edit", "close"]);
});

test("a clean report missing a run's results leaves the managed issue open", async () => {
  const result = await runSkipReport({ results: { 7: junit([["runs", "pass"]]) }, issues: [openIssue] });
  expect(result.code, result.stderr).toBe(0);
  expect(result.writes).toEqual([
    { verb: "edit", input: expect.stringContaining("Results of 1 runs could not be downloaded") },
  ]);
});

test("a window with no downloadable results fails instead of publishing", async () => {
  const result = await runSkipReport({ results: {}, issues: [openIssue] });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("No test results on main in the window");
  expect(result.writes).toEqual([]);
});

test("--run reports one run's results without touching the managed issue", async () => {
  const result = await runSkipReport({
    results: { 7: junit([["needs a Windows host", "skip"]]) },
    issues: [openIssue],
    args: ["--run", "7"],
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "Bun test results from [run 7](https://github.com/owner/repo/actions/runs/7).",
  );
  expect(result.stdout).toContain("`needs a Windows host`");
  expect(result.writes).toEqual([]);
});
