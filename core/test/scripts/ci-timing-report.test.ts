import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { renderCiTimingReport } from "../../../scripts/ci-timing-render.ts";
import {
  DAY_MS,
  GitHubUnavailableError,
  RUN_FETCH_CONCURRENCY,
  collectCiRuns,
  listWorkflowRuns,
} from "../../../scripts/ci-timing-source.ts";

const marker = "<!-- lando-ci-timing-report:v1 -->";
const owned = {
  number: 42,
  title: "CI timing report",
  body: `${marker}\nOld report`,
  state: "closed",
  user: { login: "github-actions[bot]" },
};
const outsiders = [
  { ...owned, number: 11, user: { login: "human" } },
  { ...owned, number: 12, body: `Quoted\n${owned.body}` },
  { ...owned, number: 13, pull_request: {} },
  { ...owned, number: 14, title: "An unrelated report" },
];
const api = "repos/owner/repo/actions";
const runPath = `${api}/workflows/ci.yml/runs`;
const issuePath = "repos/owner/repo/issues";
const Call = Schema.Struct({ args: Schema.Array(Schema.String), body: Schema.String });

type Reply = { readonly responses: readonly (number | object)[] };
const reply = (...responses: Reply["responses"]): Reply => ({ responses });

async function runReport(routes: Readonly<Record<string, Reply>>) {
  const root = await mkdtemp(join(tmpdir(), "ci-timing-report-"));
  try {
    const gh = join(root, "gh");
    await Bun.write(
      gh,
      `#!${process.execPath}
const routes = await Bun.file("routes.json").json();
const args = process.argv.slice(2);
const endpoint = args.at(-1);
const key = endpoint.split("?")[0];
const body = await new Response(Bun.stdin.stream()).text();
// The report fetches runs concurrently, so serialize this fake's call log.
const { mkdirSync, rmdirSync } = await import("node:fs");
for (;;) {
  try {
    mkdirSync("calls.lock");
    break;
  } catch {
    await Bun.sleep(2);
  }
}
let previous;
try {
  previous = await Bun.file("calls.json").json();
  await Bun.write("calls.json", JSON.stringify([...previous, { args, body }]));
} finally {
  rmdirSync("calls.lock");
}
if (args[0] === "issue") process.exit(0);
const responses = routes[key]?.responses;
if (!responses) throw new Error("Unexpected route " + endpoint);
if (key === ${JSON.stringify(runPath)} && !new URLSearchParams(endpoint.split("?")[1]).has("created")) {
  throw new Error("Unbounded workflow run query");
}
const count = previous.filter((call) => call.args.at(-1)?.split("?")[0] === key).length;
const result = responses[Math.min(count, responses.length - 1)];
if (Array.isArray(result) && (!args.includes("--paginate") || !args.includes("--slurp"))) {
  throw new Error("Missing pagination");
}
if (typeof result === "number") {
  process.stdout.write("[");
  process.stderr.write(key.endsWith("/issues")
    ? "gh: upstream failure (HTTP " + result + ")\\n"
    : "gh: HTTP " + result + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify(result));
`,
    );
    await chmod(gh, 0o755);
    await Bun.write(join(root, "routes.json"), JSON.stringify(routes));
    await Bun.write(join(root, "calls.json"), "[]");
    const summary = Bun.file(join(root, "summary.md"));
    const child = Bun.spawn(
      [process.execPath, resolve(import.meta.dirname, "../../../scripts/ci-timing-report.ts")],
      {
        cwd: root,
        stdout: "ignore",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          GH_REPO: "owner/repo",
          GITHUB_STEP_SUMMARY: summary.name,
        },
      },
    );
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    const calls = Schema.decodeUnknownSync(Schema.Array(Call))(
      await Bun.file(join(root, "calls.json")).json(),
    );
    return {
      code,
      error,
      summary: (await summary.exists()) ? await summary.text() : undefined,
      writes: calls.filter((call) => call.args[0] !== "api"),
      reads: calls.filter((call) => call.args[0] === "api"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("publishes both windows using every paginated attempt, with genuine execution evidence", async () => {
  const minute = 60_000;
  const now = Date.now();
  const near = now - 60 * minute;
  const iso = (ms: number) => new Date(ms).toISOString();
  const name = "build | <img> @everyone";
  const job = (id: number, queue: number, duration: number) => ({
    id,
    name,
    created_at: iso(near),
    started_at: iso(near + queue * minute),
    completed_at: iso(near + (queue + duration) * minute),
    runner_id: 7,
    conclusion: "success",
  });
  const placeholder = { ...job(202, 0, 18), runner_id: null, conclusion: "cancelled" };
  const skipped = { ...job(203, 0, 19), conclusion: "skipped" };
  const noQueue = { ...job(204, 0, 5), created_at: null };
  const noRunner = {
    ...job(301, 2, 40),
    runner_id: null,
    steps: [{ conclusion: "success", started_at: iso(near), completed_at: iso(near + minute) }],
  };
  const recent = { id: 17, created_at: iso(near), run_attempt: 2, conclusion: "success" };
  const older = {
    id: 21,
    created_at: iso(now - 3 * 24 * 60 * minute),
    run_attempt: 1,
    conclusion: "success",
  };

  const result = await runReport({
    [runPath]: reply(502, [
      { total_count: 2, workflow_runs: [recent] },
      { total_count: 2, workflow_runs: [older] },
    ]),
    [`${api}/runs/17/attempts/1`]: reply({ conclusion: "cancelled" }),
    [`${api}/runs/17/attempts/1/jobs`]: reply([
      { total_count: 3, jobs: [job(201, 1, 10), placeholder] },
      { total_count: 3, jobs: [skipped] },
    ]),
    [`${api}/runs/17/attempts/2/jobs`]: reply([{ total_count: 2, jobs: [job(205, 4, 20), noQueue] }]),
    [`${api}/runs/21/attempts/1/jobs`]: reply([{ total_count: 1, jobs: [noRunner] }]),
    [issuePath]: reply(502, [outsiders, [owned]]),
  });

  expect(result.code).toBe(0);
  expect(result.writes.map(({ args }) => args.slice(0, 3))).toEqual([["issue", "edit", "42"]]);
  expect(result.writes[0]?.body).toBe(`${marker}\n${result.summary}`);
  expect(
    result.summary
      ?.match(/^\| (?:[^|\\]|\\.)+\|(?: \d+(?:\.\d+)? \|){6}$/gm)
      ?.map((row) => row.split("|").slice(-7, -1).map(Number)),
  ).toEqual([
    [2, 1, 4, 3, 10, 20],
    [3, 2, 4, 4, 10, 40],
  ]);
  expect(result.summary?.match(/(?:\d+\/\d+ \(\d+\.\d+%\)|runner-job minutes: \d+\.\d+)/g)).toEqual([
    "1/1 (100.0%)",
    "runner-job minutes: 10.00",
    "1/2 (50.0%)",
    "runner-job minutes: 10.00",
  ]);
  expect(result.summary?.match(/\(job \d+\)/g)).toEqual([
    "(job 205)",
    "(job 201)",
    "(job 204)",
    "(job 301)",
    "(job 205)",
    "(job 201)",
    "(job 204)",
  ]);
  // Code spans keep the untrusted name inert on GitHub and readable in the raw body.
  expect(result.summary).toContain("| `build \\| <img> @everyone` |");
  expect(result.summary).toContain("min: `build | <img> @everyone` (job");
});

test("creates the rolling issue rather than editing lookalikes", async () => {
  const result = await runReport({
    [runPath]: reply([{ total_count: 0, workflow_runs: [] }]),
    [issuePath]: reply([outsiders]),
  });

  expect(result.code).toBe(0);
  expect(result.writes.map(({ args }) => args.slice(0, 2))).toEqual([["issue", "create"]]);
  expect(result.writes[0]?.args).toContain("CI timing report");
  expect(result.writes[0]?.body).toBe(`${marker}\n${result.summary}`);
});

test("refuses to guess which duplicate owned issue to edit", async () => {
  const result = await runReport({
    [runPath]: reply([{ total_count: 0, workflow_runs: [] }]),
    [issuePath]: reply([[owned], [{ ...owned, number: 88 }]]),
  });

  expect(result.code).not.toBe(0);
  expect(result.error).toContain("Multiple managed CI timing issues");
  expect(result.writes).toEqual([]);
});

test.each([
  [502, 5],
  [403, 1],
])(
  "fails after bounded reads on HTTP %i, without publishing partial data",
  async (status, requests) => {
    const result = await runReport({ [runPath]: reply(status) });

    expect(result.code).not.toBe(0);
    expect(result.error).toContain(`HTTP ${status}`);
    expect(result.reads).toHaveLength(requests);
    expect(result.writes).toEqual([]);
    expect(result.summary).toBeUndefined();
  },
  20_000,
);

test.each([
  [1_000, "1,000-run limit"],
  [2, "Incomplete or inconsistent pagination"],
])("does not publish when the run listing is incomplete (total_count=%i)", async (total_count, error) => {
  const result = await runReport({ [runPath]: reply([{ total_count, workflow_runs: [] }]) });

  expect(result.code).not.toBe(0);
  expect(result.error).toContain(error);
  expect(result.summary).toBeUndefined();
  expect(result.writes).toEqual([]);
});

test("fetches run attempts concurrently, within the bound", async () => {
  const now = Date.now();
  const runs = Array.from({ length: 20 }, (_, index) => ({
    id: index + 1,
    created_at: new Date(now - (index + 1) * 60_000).toISOString(),
    run_attempt: 1,
    conclusion: "success",
  }));
  let inFlight = 0;
  let peak = 0;
  const get = async (args: readonly string[]): Promise<string> => {
    const path = args.at(-1) ?? "";
    if (path.startsWith(`${runPath}?`)) {
      return JSON.stringify([{ total_count: runs.length, workflow_runs: runs }]);
    }
    inFlight++;
    peak = Math.max(peak, inFlight);
    await Bun.sleep(5);
    inFlight--;
    return JSON.stringify([{ total_count: 0, jobs: [] }]);
  };

  const collected = await collectCiRuns(get, "owner/repo", now);

  expect(collected.unreadable).toEqual([]);
  expect(collected.runs.map(({ createdAtMs }) => createdAtMs)).toEqual(
    runs.map(({ created_at }) => Date.parse(created_at)),
  );
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(RUN_FETCH_CONCURRENCY);
});

const HOUR = 3_600_000;
const listedRuns = (ages: readonly number[], now: number) =>
  ages.map((ageMs, index) => ({
    id: index + 1,
    created_at: new Date(now - ageMs).toISOString(),
    run_attempt: 1,
    conclusion: "success",
  }));

const failingRunGet =
  (runs: ReturnType<typeof listedRuns>, failing: ReadonlySet<number>, error: () => Error) =>
  async (args: readonly string[]): Promise<string> => {
    const path = args.at(-1) ?? "";
    if (path.startsWith(`${runPath}?`)) {
      return JSON.stringify([{ total_count: runs.length, workflow_runs: runs }]);
    }
    const id = Number(/runs\/(\d+)\//.exec(path)?.[1]);
    if (failing.has(id)) throw error();
    return JSON.stringify([{ total_count: 0, jobs: [] }]);
  };
const badGateway = () => new GitHubUnavailableError("gh: Server Error (HTTP 502)");

test("excludes a run the API kept answering 502 for, and says so in its window", async () => {
  const now = Date.now();
  const runs = listedRuns(
    Array.from({ length: 20 }, (_, index) => (index + 1) * HOUR),
    now,
  );

  const collected = await collectCiRuns(failingRunGet(runs, new Set([3]), badGateway), "owner/repo", now);

  expect(collected.runs).toHaveLength(19);
  expect(collected.unreadable).toHaveLength(1);
  expect(renderCiTimingReport(collected, now)).toContain(
    "- Excluded runs: 1 (the GitHub API answered 502 after every retry)",
  );
});

test("fails instead of skipping a run on an error that is not a lasting 502", async () => {
  const now = Date.now();
  const runs = listedRuns([HOUR, 2 * HOUR], now);
  const forbidden = () => new Error("gh: Resource not accessible by integration (HTTP 403)");

  await expect(
    collectCiRuns(failingRunGet(runs, new Set([2]), forbidden), "owner/repo", now),
  ).rejects.toThrow("HTTP 403");
});

test("publishes nothing when unreadable runs cluster in the 24-hour window", async () => {
  const now = Date.now();
  // 10 runs in the last day and 10 older ones; 2 recent failures are 10% overall but 20% of the day.
  const runs = listedRuns(
    [
      ...Array.from({ length: 10 }, (_, index) => (index + 1) * HOUR),
      ...Array.from({ length: 10 }, (_, index) => (index + 2) * 24 * HOUR),
    ],
    now,
  );

  await expect(
    collectCiRuns(failingRunGet(runs, new Set([1, 2]), badGateway), "owner/repo", now),
  ).rejects.toThrow("2 of 10 CI runs in the last 1 day(s) could not be read; report not published.");
});

test("lists a range past GitHub's 1,000-run cap one day at a time", async () => {
  const asOfMs = Date.parse("2026-12-08T00:00:00Z");
  const runs = Array.from({ length: 1_200 }, (_, index) => ({
    id: index + 1,
    created_at: new Date(asOfMs - (index % 7) * DAY_MS - 60_000).toISOString(),
    run_attempt: 1,
    conclusion: "success",
  }));
  const ranges: string[] = [];
  const listed = await listWorkflowRuns(
    async (args) => {
      const created = new URLSearchParams(args.at(-1)?.split("?")[1]).get("created") ?? "";
      ranges.push(created);
      const [from = 0, to = 0] = created.split("..").map((instant) => Date.parse(instant));
      const matching = runs.filter(
        ({ created_at }) => Date.parse(created_at) >= from && Date.parse(created_at) <= to,
      );
      return JSON.stringify([{ total_count: matching.length, workflow_runs: matching.slice(0, 1_000) }]);
    },
    "owner/repo",
    { workflow: "ci.yml", fromMs: asOfMs - 7 * DAY_MS, toMs: asOfMs },
  );
  expect(listed.map(({ id }) => id).toSorted((a, b) => a - b)).toEqual(runs.map(({ id }) => id));
  expect(ranges).toHaveLength(9);
});
