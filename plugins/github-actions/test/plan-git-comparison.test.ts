import { describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { type GitComparison, planWorkflows } from "../src/operations.ts";
import type { PlanWorkflowsOptions } from "../src/schema.ts";
import { repository } from "./fixtures.ts";

const docs = `on:
  pull_request:
    branches: [main]
    paths: ["docs/**"]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo docs
`;
const [base, mergeBase, head] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [string, string, string];
const comparison = (changes: Partial<GitComparison> = {}): GitComparison => ({
  base: { ref: "origin/main", commit: base, branch: "main" },
  mergeBase,
  head,
  changedFiles: ["docs/intro.md"],
  ...changes,
});
const plan = async (options: Omit<PlanWorkflowsOptions, "root">, payload?: unknown) => {
  await using repo = await repository({ "docs.yml": docs });
  const eventPath = join(repo.root, "event.json");
  if (payload !== undefined) await writeFile(eventPath, JSON.stringify(payload));
  return await Effect.runPromise(
    planWorkflows({ root: repo.root, ...options, ...(payload === undefined ? {} : { eventPath }) }).pipe(
      Effect.map((report) => ({ event: report.event, trigger: report.workflows[0]?.trigger?.reason })),
      Effect.catch((error) =>
        Effect.succeed({ error: "flag" in error ? [error.reason, error.flag] : error.reason }),
      ),
    ),
  );
};

describe("planning with a git comparison", () => {
  it("takes the changed files and base branch from git and echoes the endpoints as caller-supplied", async () => {
    expect(await plan({ event: "pull_request", gitComparison: comparison() })).toEqual({
      event: {
        name: "pull_request",
        mode: "simulated",
        baseRef: "main",
        activity: "opened",
        changedFiles: 1,
        gitComparison: {
          source: "caller-supplied-local-git",
          base: { ref: "origin/main", commit: base, branch: "main" },
          mergeBase,
          head,
        },
        vars: [],
        assumptions: [],
      },
      trigger: "event-matched",
    });
  });

  it("plans an explicit --base-ref what-if against the same changes and reports both bases", async () => {
    const report = await plan({ event: "pull_request", baseRef: "release", gitComparison: comparison() });
    expect(report).toMatchObject({
      event: { baseRef: "release", gitComparison: { base: { branch: "main" } } },
      trigger: "branch-filter",
    });
  });

  it("decides path filters from an empty comparison and needs --base-ref when git names no branch", async () => {
    expect(
      await plan({ event: "pull_request", gitComparison: comparison({ changedFiles: [] }) }),
    ).toMatchObject({
      event: { changedFiles: "empty" },
      trigger: "path-filter",
    });
    const tag = comparison({ base: { ref: "v1", commit: base } });
    expect(await plan({ event: "pull_request", gitComparison: tag })).toEqual({ error: "base-ref-required" });
    expect(await plan({ event: "pull_request", baseRef: "main", gitComparison: tag })).toMatchObject({
      event: { baseRef: "main", gitComparison: { base: { ref: "v1" } } },
    });
  });

  it("refuses a comparison outside pull requests or alongside other changed-file sources", async () => {
    expect([
      await plan({ event: "push", ref: "main", gitComparison: comparison() }),
      await plan({ event: "pull_request", changedFiles: ["a"], gitComparison: comparison() }),
      await plan({ event: "pull_request", noChangedFiles: true, gitComparison: comparison() }),
    ]).toEqual([
      { error: ["flag-not-applicable", "--diff"] },
      { error: "conflicting-changed-files" },
      { error: "conflicting-changed-files" },
    ]);
  });

  it("accepts a payload the git facts agree with and refuses one they contradict", async () => {
    const payload = (baseRef: string, headSha: string) => ({
      action: "opened",
      pull_request: { base: { ref: baseRef }, head: { sha: headSha } },
    });
    expect(
      await plan({ event: "pull_request", gitComparison: comparison() }, payload("main", head)),
    ).toMatchObject({
      event: { mode: "supplied", baseRef: "main", changedFiles: 1 },
    });
    expect([
      await plan({ event: "pull_request", gitComparison: comparison() }, payload("release", head)),
      await plan({ event: "pull_request", gitComparison: comparison() }, payload("main", "d".repeat(40))),
    ]).toEqual([{ error: "event-payload-conflict" }, { error: "event-payload-conflict" }]);
  });
});
