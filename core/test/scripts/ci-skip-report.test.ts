import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type CollectedJob,
  type ExpectedSkip,
  type JobBinding,
  type RunCandidate,
  boundJobs,
  classifySkippedTests,
  emptySkipLedger,
  ownerBindings,
  recordJobLog,
  selectDailyRuns,
} from "../../../scripts/ci-skip-report-data.ts";
import { fitSkipReportIssue } from "../../../scripts/ci-skip-report-render.ts";
import type { CiRun, JobTiming } from "../../../scripts/ci-timing-source.ts";

const file = "core/test/demo.test.ts";
const other = "core/test/other.test.ts";
const unit: JobBinding = { workflow: "ci.yml", job: "unit-tests-linux-x64-shard" };
const owners = new Map<string, readonly JobBinding[]>([
  [file, [unit]],
  [other, [unit]],
]);

const bunLog = (groups: Readonly<Record<string, readonly string[]>>): string =>
  [
    "bun test v1.4.5",
    ...Object.entries(groups).flatMap(([path, results]) => [`::group::${path}:`, ...results, "::endgroup::"]),
    "Ran 1 tests across 1 file. [1ms]",
  ].join("\n");

const unitJob = (
  runId: number,
  overrides: Partial<Omit<CollectedJob, "incomplete">> = {},
): Omit<CollectedJob, "incomplete"> => ({
  workflow: "ci.yml",
  jobId: "unit-tests-linux-x64-shard",
  jobName: "unit-tests-linux-x64-shard (1, ubuntu-26.04)",
  runId,
  createdAtMs: runId * 1_000,
  ...overrides,
});

const classify = (
  jobs: readonly (readonly [Omit<CollectedJob, "incomplete">, string | undefined])[],
  expectedSkips: readonly ExpectedSkip[] = [],
) => {
  const ledger = emptySkipLedger();
  for (const [job, log] of jobs) recordJobLog(ledger, job, log);
  return classifySkippedTests({ ledger, owners, expectedSkips });
};

test("a test skipped in every collected job is never-ran; a pass anywhere clears it", () => {
  const result = classify([
    [unitJob(1), bunLog({ [file]: ["(skip) windows only", "(skip) gated", "(pass) ran [1ms]"] })],
    [unitJob(2), bunLog({ [file]: ["(skip) windows only", "(pass) gated [1ms]"] })],
  ]);
  expect(result).toEqual({
    neverRan: [
      {
        file,
        name: "windows only",
        lastJobName: "unit-tests-linux-x64-shard (1, ubuntu-26.04)",
        lastRunId: 2,
      },
    ],
    unknown: [],
    staleAllowlist: [],
  });
});

test("full printed names keep same-named leaves in different describe blocks apart", () => {
  const result = classify([
    [
      unitJob(1),
      bunLog({ [file]: ["(skip) group a > leaf", "(skip) group b > leaf", "(pass) group b > leaf"] }),
    ],
  ]);
  expect(result.neverRan.map(({ name }) => name)).toEqual(["group a > leaf"]);
});

test("a skip is unknown when an owning job is missing, unreadable, or its log is incomplete", () => {
  const skipped = bunLog({
    [file]: ["(skip) maybe"],
    "test/scenarios/generated/guides/unowned.test.ts": ["(skip) e2e"],
  });
  expect(classify([[unitJob(1, { workflow: "nightly.yml", jobId: "other" }), skipped]]).unknown).toEqual([
    { file, name: "maybe", lastJobName: "unit-tests-linux-x64-shard (1, ubuntu-26.04)", lastRunId: 1 },
  ]);
  expect(
    classify([
      [unitJob(1), skipped],
      [unitJob(2), undefined],
    ]).unknown,
  ).toHaveLength(1);
  const truncated = ["bun test v1.4.5", `::group::${file}:`, "(pass) cut off [1ms]"].join("\n");
  const result = classify([
    [unitJob(1), skipped],
    [unitJob(2), truncated],
  ]);
  expect(result.neverRan).toEqual([]);
  expect(result.unknown.map(({ name }) => name)).toEqual(["maybe"]);
});

test("allowlisted skips leave the report, and entries that excuse nothing or vanished are stale", () => {
  const third = "core/test/third.test.ts";
  const expectedSkips: readonly ExpectedSkip[] = [
    { file, name: "still skipped", reason: "needs a Windows host" },
    { file, name: "now runs", reason: "fixed" },
    { file, name: "renamed", reason: "gone" },
    { file: other, reason: "opt-in cases beside cases that always run" },
    { file: third, reason: "every case runs now" },
  ];
  const ledger = emptySkipLedger();
  recordJobLog(
    ledger,
    unitJob(1),
    bunLog({
      [file]: ["(skip) still skipped", "(pass) now runs [1ms]"],
      [other]: ["(skip) opt-in", "(pass) always runs [1ms]"],
      [third]: ["(pass) runs [1ms]"],
    }),
  );
  const result = classifySkippedTests({
    ledger,
    owners: new Map([...owners, [third, [unit]]]),
    expectedSkips,
  });
  expect(result.neverRan).toEqual([]);
  expect(result.staleAllowlist).toEqual([
    { file, name: "now runs", kind: "unneeded" },
    { file, name: "renamed", kind: "absent" },
    { file: third, name: undefined, kind: "unneeded" },
  ]);
});

const timing = (id: number, name: string, conclusion = "success"): JobTiming => ({
  id,
  name,
  conclusion,
  queueMs: undefined,
  runMs: 1,
});

test("only successful bound jobs count, the latest attempt of each job wins, and called workflows match", () => {
  const bindings: readonly JobBinding[] = [
    unit,
    { workflow: "ci.yml", job: "build-linux-x64" },
    { workflow: "xdebug-bump.yml", job: "bump" },
  ];
  const run: CiRun = {
    id: 1,
    createdAtMs: 0,
    attempts: [
      { cancelled: false, jobs: [timing(1, "unit-tests-linux-x64-shard (1, ubuntu-26.04)", "failure")] },
      {
        cancelled: false,
        jobs: [
          timing(2, "unit-tests-linux-x64-shard (1, ubuntu-26.04)"),
          timing(3, "unit-tests-linux-x64-shard (2, ubuntu-26.04)", "failure"),
          timing(4, "build-linux-x64-extra"),
          timing(5, "build-linux-x64"),
        ],
      },
    ],
  };
  expect(boundJobs(run, "ci.yml", bindings).map(({ githubJobId }) => githubJobId)).toEqual([2, 5]);
  const called: CiRun = {
    id: 2,
    createdAtMs: 0,
    attempts: [{ cancelled: false, jobs: [timing(6, "bump / bump")] }],
  };
  expect(boundJobs(called, "xdebug-bump.yml", bindings)).toEqual([
    { githubJobId: 6, jobId: "bump", jobName: "bump / bump" },
  ]);
});

test("each UTC day keeps the run with the most bound jobs, newest on a tie", () => {
  const candidate = (id: number, createdAt: string, jobs: number): RunCandidate => ({
    workflow: "ci.yml",
    run: { id, createdAtMs: Date.parse(createdAt), attempts: [] },
    jobs: Array.from({ length: jobs }, (_, index) => ({ githubJobId: index, jobId: "job", jobName: "job" })),
  });
  const selected = selectDailyRuns([
    candidate(1, "2026-12-07T23:00:00Z", 2),
    candidate(2, "2026-12-07T08:00:00Z", 5),
    candidate(3, "2026-12-06T09:00:00Z", 3),
    candidate(4, "2026-12-06T10:00:00Z", 3),
    candidate(5, "2026-12-05T10:00:00Z", 0),
  ]);
  expect(selected.map(({ run }) => run.id)).toEqual([2, 4]);
});

test("files map to the jobs of their owning selections", () => {
  const owned = ownerBindings(
    [
      { path: "a.test.ts", owners: ["unit", "live"] },
      { path: "b.go", owners: ["helper"] },
      { path: "c.integration.test.ts", owners: ["manual"] },
    ],
    [
      { id: "live", jobs: [{ workflow: "nightly.yml", job: "live" }, unit] },
      { id: "helper", runner: "go", jobs: [{ workflow: "ci.yml", job: "container-helper" }] },
    ],
  );
  expect([...owned]).toEqual([["a.test.ts", [unit, { workflow: "nightly.yml", job: "live" }]]]);
});

test("the issue body drops never-ran tests to fit while the summary keeps them all", () => {
  const asOfMs = Date.parse("2026-12-07T00:00:00Z");
  const marker = "<!-- lando-ci-skip-report:v1 -->";
  const ledger = emptySkipLedger();
  const names = Array.from({ length: 40 }, (_, index) => `skipped ${String(index).padStart(2, "0")}`);
  recordJobLog(ledger, unitJob(1), bunLog({ [file]: names.map((name) => `(skip) ${name}`) }));
  const model = classifySkippedTests({ ledger, owners, expectedSkips: [] });
  const { report, body } = fitSkipReportIssue(model, {
    asOfMs,
    windowDays: 14,
    notes: [],
    marker,
    limit: 1_200,
  });
  expect(report).toContain("`skipped 39`");
  expect(body.startsWith(`${marker}\n`)).toBe(true);
  expect(body.length).toBeLessThanOrEqual(1_200);
  expect(body).toContain("## Never ran (40)");
  expect(body).not.toContain("`skipped 39`");
});

const issueMarker = "<!-- lando-ci-skip-report:v1 -->";
const ownedFile = "core/test/scripts/ci-skip-report.test.ts";

async function runSkipReport(input: {
  readonly log: string | undefined;
  readonly issues: readonly object[];
}) {
  const root = await mkdtemp(join(tmpdir(), "ci-skip-report-"));
  try {
    const now = new Date().toISOString();
    const routes = {
      "repos/owner/repo/actions/workflows/ci.yml/runs": [
        {
          total_count: 1,
          workflow_runs: [{ id: 7, created_at: now, run_attempt: 1, conclusion: "failure" }],
        },
      ],
      "repos/owner/repo/actions/runs/7/attempts/1/jobs": [
        {
          total_count: 1,
          jobs: [
            {
              id: 70,
              name: "unit-tests-linux-x64-shard (1, ubuntu-26.04)",
              conclusion: "success",
              started_at: now,
              completed_at: now,
              runner_id: 1,
            },
          ],
        },
      ],
      ...(input.log === undefined ? {} : { "repos/owner/repo/actions/jobs/70/logs": input.log }),
      "repos/owner/repo/issues": [input.issues],
    };
    const gh = join(root, "gh");
    await Bun.write(
      gh,
      `#!${process.execPath}
const { appendFileSync } = await import("node:fs");
const args = process.argv.slice(2);
const input = await new Response(Bun.stdin.stream()).text();
appendFileSync("calls.jsonl", JSON.stringify({ args, input }) + "\\n");
if (args[0] === "issue") process.exit(0);
const key = args.at(-1).split("?")[0];
const routes = await Bun.file("routes.json").json();
const reply = routes[key] ?? (key.endsWith("/runs") ? [{ total_count: 0, workflow_runs: [] }] : undefined);
if (reply === undefined) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
process.stdout.write(typeof reply === "string" ? reply : JSON.stringify(reply));
`,
    );
    await chmod(gh, 0o755);
    await Bun.write(join(root, "routes.json"), JSON.stringify(routes));
    await Bun.write(join(root, "calls.jsonl"), "");
    const summary = join(root, "summary.md");
    const child = Bun.spawn(
      [process.execPath, resolve(import.meta.dirname, "../../../scripts/ci-skip-report.ts")],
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
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    const calls = (await Bun.file(join(root, "calls.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { readonly args: readonly string[]; readonly input: string });
    return {
      code,
      stderr,
      summary: await Bun.file(summary).text(),
      writes: calls
        .filter(({ args }) => args[0] === "issue")
        .map(({ args, input }) => ({ verb: args[1], input })),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("publishing opens the managed issue for a never-ran test from a failed run's successful job", async () => {
  const result = await runSkipReport({
    log: bunLog({ [ownedFile]: ["(pass) runs [1ms]", "(skip) needs a Windows host"] }),
    issues: [],
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.summary).toContain("`needs a Windows host`");
  expect(result.writes).toEqual([{ verb: "create", input: expect.stringContaining("## Never ran (1)") }]);
  expect(result.writes[0]?.input.startsWith(`${issueMarker}\n`)).toBe(true);
});

test("publishing a clean report updates and closes the open managed issue", async () => {
  const result = await runSkipReport({
    log: bunLog({ [ownedFile]: ["(pass) runs [1ms]"] }),
    issues: [
      {
        number: 5,
        title: "CI skip report",
        body: `${issueMarker}\nold findings`,
        state: "open",
        user: { login: "github-actions[bot]" },
      },
    ],
  });
  expect(result.code).toBe(0);
  expect(result.writes.map(({ verb }) => verb)).toEqual(["edit", "close"]);
});

test("a clean report from an unreadable job log leaves the managed issue open", async () => {
  const result = await runSkipReport({
    log: undefined,
    issues: [
      {
        number: 5,
        title: "CI skip report",
        body: `${issueMarker}\nold findings`,
        state: "open",
        user: { login: "github-actions[bot]" },
      },
    ],
  });
  expect(result.code).toBe(0);
  expect(result.writes).toEqual([
    { verb: "edit", input: expect.stringContaining("1 job logs were unreadable") },
  ]);
});
