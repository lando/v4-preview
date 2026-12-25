import { describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { type GitComparison, planWorkflows } from "../src/operations.ts";
import type { PlanWorkflowsOptions } from "../src/schema.ts";
import { repository } from "./fixtures.ts";

const docs = `on:
  push:
    branches: [main]
    tags: ["v*"]
    paths: ["docs/**"]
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
const tips = { before: { ref: "old-tip", commit: base }, head };
const comparison = (changes: Partial<Extract<GitComparison, { mergeBase: string }>> = {}): GitComparison => ({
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

  it("requires a pushed ref and checks payload endpoints against the selected tips", async () => {
    const gitComparison = { ...tips, commitCount: 1, changedFiles: ["docs/index.md"] };
    const options = { event: "push", gitComparison } as const;
    const payload = { ref: "refs/heads/main", before: base, after: head };
    expect(await plan(options, payload)).toEqual({
      event: {
        name: "push",
        mode: "supplied",
        ref: payload.ref,
        changedFiles: 1,
        gitComparison: { source: "caller-supplied-local-git", ...tips, commitCount: 1 },
        vars: [],
        assumptions: [],
      },
      trigger: "event-matched",
    });
    expect(await plan(options)).toEqual({ error: "ref-required" });
    for (const conflict of [{ before: head }, { after: base }, { created: true }])
      expect(await plan(options, { ...payload, ...conflict })).toEqual({ error: "event-payload-conflict" });
    expect(await plan({ event: "pull_request", gitComparison })).toEqual({
      error: ["flag-not-applicable", "--diff"],
    });
  });

  it("rejects malformed push facts and deleted refs before comparing tips", async () => {
    const options = { event: "push", ref: "main" } as const;
    for (const invalid of [
      { created: "false" },
      { deleted: 1 },
      { forced: null },
      { before: "missing" },
      { after: [] },
      { created: false, before: "0".repeat(40) },
    ])
      expect(await plan(options, invalid)).toEqual({ error: "event-payload-invalid" });
    for (const deletion of [{ deleted: true }, { after: "0".repeat(40) }])
      expect(await plan(options, deletion)).toEqual({ error: "push-deletion-unsupported" });
    expect(
      await plan({ ...options, changedFiles: ["docs/new"] }, { created: true, before: "0".repeat(40) }),
    ).toMatchObject({ trigger: "event-matched" });
  });

  it("keeps a tag comparison tied to the pushed ref and both payload tips", async () => {
    const gitComparison = { ...tips, pathFilters: "tag" } as const;
    const options = { event: "push", gitComparison } as const;
    const payload = { ref: "refs/tags/v1", before: base, after: head };
    expect(await plan(options, payload)).toMatchObject({
      event: { changedFiles: "unknown", gitComparison },
      trigger: "event-matched",
    });
    expect(await plan(options, { ...payload, after: base })).toEqual({ error: "event-payload-conflict" });
    expect(await plan(options, { ...payload, ref: "main" })).toEqual({ error: "invalid-options" });
  });

  it("skips only path filters for tags and pushes above 1,000 commits", async () => {
    const small = { ...tips, commitCount: 1000, changedFiles: ["src/code"] };
    const large = { ...tips, commitCount: 1001, pathFilters: "always-run" } as const;
    const check = (ref: string, gitComparison: GitComparison) => plan({ event: "push", ref, gitComparison });
    expect(await check("main", small)).toMatchObject({ trigger: "path-filter" });
    expect(await check("refs/tags/v1", small)).toMatchObject({ trigger: "event-matched" });
    expect(await check("main", large)).toMatchObject({
      event: { changedFiles: "unknown", gitComparison: large },
      trigger: "event-matched",
    });
    expect(await check("other", large)).toMatchObject({ trigger: "branch-filter" });
  });

  it("refuses mismatched comparison kinds or multiple changed-file sources", async () => {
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
