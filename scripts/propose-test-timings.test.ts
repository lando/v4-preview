import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { shardSources, unitShardProblem } from "./propose-test-timings.ts";
import { TEST_TIMINGS_FILE } from "./test-timing-data.ts";

const run = { databaseId: 42, headSha: "a".repeat(40) };
const unit = (index: number) => ({
  name: `unit-tests-linux-x64-shard (${index}, ubuntu-26.04)`,
  id: 100 + index,
  run_id: run.databaseId,
  started_at: "2026-12-15T10:00:00Z",
  completed_at: "2026-12-15T10:12:00Z",
  head_sha: run.headSha,
  status: "completed",
  conclusion: "success",
});
const jobs = [1, 2, 3, 4].map(unit);
const rest = jobs.slice(1);

test("the accepted job names match the CI matrix", async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml")).text(),
  ) as {
    jobs: Record<string, { strategy: { matrix: Record<string, unknown> } }>;
  };
  const matrix = workflow.jobs["unit-tests-linux-x64-shard"]?.strategy.matrix;
  expect(Object.keys(matrix ?? {})).toEqual(["shard", "runs-on"]);
  expect(matrix).toEqual({ shard: [1, 2, 3, 4], "runs-on": ["ubuntu-26.04"] });
  expect(unitShardProblem(run, jobs)).toBeUndefined();
});

test("unrelated failed and running jobs do not disqualify complete unit shards", () => {
  expect(
    unitShardProblem(run, [
      ...jobs,
      { ...unit(1), name: "guide", conclusion: "failure" },
      { ...unit(2), name: "provider", status: "in_progress", conclusion: null },
    ]),
  ).toBeUndefined();
});

test.each([
  [rest, "Missing unit jobs"],
  [[...jobs, unit(1)], "Duplicate"],
  [[...jobs, unit(5)], "Unexpected"],
  [[...rest, { ...unit(1), name: `${unit(1).name} extra` }], "Unexpected"],
  [[...rest, { ...unit(1), run_id: 41 }], "does not match"],
  [[...rest, { ...unit(1), head_sha: "b".repeat(40) }], "does not match"],
  [[...rest, { ...unit(1), status: "in_progress" }], "in_progress"],
  [[...rest, { ...unit(1), conclusion: "failure" }], "failure"],
  [[...rest, { ...unit(1), conclusion: "skipped" }], "skipped"],
] as const)("rejects an ineligible shard set %#", (input, reason) => {
  expect(unitShardProblem(run, input)).toContain(reason);
});

const artifact = (i: number) => ({
  id: 201 + i,
  name: `unit-test-timings-${i + 1}`,
  expired: false,
  created_at: "2026-12-15T10:11:00Z",
});
const artifacts = [0, 1, 2, 3].map(artifact);

test("a partial retry uses the actual execution window of each successful shard", () => {
  const retry = {
    ...unit(1),
    id: 105,
    started_at: "2026-12-15T11:00:00Z",
    completed_at: "2026-12-15T11:12:00Z",
  };
  const latest = [retry, ...rest];
  expect(() => shardSources(latest, artifacts)).toThrow("within its successful shard execution");
  const replacement = { ...artifact(0), id: 205, created_at: "2026-12-15T11:11:00Z" };
  expect(shardSources(latest, [replacement, ...artifacts.slice(1)]).map((s) => s.artifactId)).toEqual([
    205, 202, 203, 204,
  ]);
});

test("duplicate, undated and late artifacts are ineligible", () => {
  const first = artifact(0);
  expect(() => shardSources(jobs, [...artifacts, { ...first, id: 205 }])).toThrow("Duplicate");
  for (const created_at of [null, "2026-12-15T10:13:00Z"]) {
    expect(() => shardSources(jobs, [{ ...first, created_at }, ...artifacts.slice(1)])).toThrow(
      "within its successful shard execution",
    );
  }
});

test.skipIf(process.platform === "win32")(
  "CLI falls back on expiry and rejects an artifact replacement during download",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "timing-refresh-"));
    try {
      expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd }).exitCode).toBe(0);
      await Bun.write(join(cwd, "package.json"), '{"workspaces":[]}');
      for (const { name, id } of artifacts) {
        const file = `scripts/${name}.test.ts`;
        await Bun.write(join(cwd, file), "");
        await Bun.write(
          join(cwd, "unit-test-timings.json"),
          JSON.stringify({ version: 1, revision: run.headSha, files: { [file]: 100 } }),
        );
        expect(Bun.spawnSync(["zip", "-q", `${id}.zip`, "unit-test-timings.json"], { cwd }).exitCode).toBe(0);
      }
      await Bun.write(join(cwd, TEST_TIMINGS_FILE), '{"version":1,"files":{}}');
      const main = { ...run, headBranch: "main", event: "push" };
      const newer = jobs.map((job) => ({ ...job, run_id: 43 }));
      await Bun.write(
        join(cwd, "gh"),
        `#!/bin/sh
set -eu
case "$*" in
  *--status*) exit 2 ;;
  "run list "*"--workflow ci.yml --branch main --event push --commit ${run.headSha}"*)
    if [ "$MODE" = normal ]; then echo '${JSON.stringify([{ ...main, databaseId: 43 }, main])}'
    else echo '${JSON.stringify([main])}'; fi ;;
  *"/43/jobs?filter=latest"*) echo '${JSON.stringify([{ jobs: newer }])}' ;;
  *"/43/artifacts?"*) echo '${JSON.stringify([{ artifacts: artifacts.map((a) => ({ ...a, expired: true })) }])}' ;;
  *"/42/jobs?filter=latest"*)
    if [ -f "retry.done" ] && [ "$MODE" = retry ]; then
      echo '${JSON.stringify([{ jobs: jobs.map((job) => ({ ...job, id: job.id + 20 })) }])}'
    else
      echo '${JSON.stringify([{ jobs: jobs.slice(0, 2) }, { jobs: jobs.slice(2) }])}'
    fi ;;
  *"/42/artifacts?"*)
    if [ -f "$MODE.done" ] && [ "$MODE" = race ]; then
      echo '${JSON.stringify([{ artifacts: artifacts.map((a) => ({ ...a, id: a.id + 10 })) }])}'
    else
      echo '${JSON.stringify([{ artifacts }])}'
    fi ;;
  *"/actions/artifacts/"*"/zip")
    touch "$MODE.done"
    cat "$(basename "$(dirname "$2")").zip" ;;
  *) exit 3 ;;
esac
`,
      );
      await chmod(join(cwd, "gh"), 0o755);
      for (const mode of ["normal", "race", "retry"]) {
        const dir = join(cwd, mode);
        const child = Bun.spawn(
          [process.execPath, "run", join(import.meta.dir, "propose-test-timings.ts"), run.headSha, dir],
          {
            cwd,
            env: {
              ...process.env,
              MODE: mode,
              PATH: cwd + delimiter + process.env.PATH,
              GITHUB_REPOSITORY: "example/project",
              GITHUB_SERVER_URL: "https://example.org",
            },
            stdout: "pipe",
            stderr: "inherit",
          },
        );
        expect(await child.exited).toBe(0);
        if (mode !== "normal") {
          expect(await Bun.file(join(dir, TEST_TIMINGS_FILE)).exists()).toBe(false);
          expect(await new Response(child.stdout).text()).toContain(
            "Unit jobs or artifacts changed during download",
          );
          continue;
        }
        expect(await Bun.file(join(dir, "report.md")).text()).toContain("main push CI run #42]");
        expect((await Bun.file(join(dir, TEST_TIMINGS_FILE)).json()).revision).toBe(run.headSha);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
