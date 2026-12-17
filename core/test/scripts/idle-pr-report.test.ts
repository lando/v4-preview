import { expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { renderMarkdown } from "../../../scripts/idle-pr-report.ts";
import {
  type Evidence,
  type PullEvidence,
  type Run,
  classifyAutomation,
  classifyPulls,
  classifyStack,
} from "../../../scripts/idle-pr-report-data.ts";
import { refreshMergeability } from "../../../scripts/idle-pr-report-github.ts";
import { AttemptJobs, PullDetails } from "../../../scripts/idle-pr-report-wire.ts";

const complete = <T>(items: readonly T[] = []): Evidence<T> => ({ state: "complete", items });
const head = "121d9422e0c389f19a8fcc9e53f36173f9ecc900";
const prior = "597ae3ce181e7b666a71955bf685ef10b219d189";
const substantiveAt = "2026-11-27T03:29:37Z";
const clock = { asOfMs: Date.parse("2026-12-01T12:00:00Z"), idleDays: 3 };

// Normalized observations from PR #2519; tests add later noise or replace individual evidence streams.
const pull: PullEvidence = {
  number: 2519,
  title: "chore: bump stock nginx and elasticsearch image defaults",
  author: "AaronFeledy",
  draft: false,
  openedAt: "2026-11-19T22:59:18Z",
  headSha: head,
  baseBranch: "main",
  recordedBaseSha: "0c448322156bb80fb313a25cd224c67b13c14096",
  targetSha: null,
  behind: null,
  mergeability: "UNKNOWN",
  timeline: complete([{ kind: "commit", at: substantiveAt, sha: head, parents: 1, changed: true }]),
  headRuns: complete(),
  branchRuns: complete(),
  targetCi: null,
  issues: complete(),
  stack: { state: "none" },
  automation: { state: "not-applicable" },
  targetOverlap: { state: "unknown", items: [] },
  limits: [],
};

const latestRun: Run = {
  id: 43,
  attempt: 1,
  headSha: head,
  status: "completed",
  conclusion: "success",
  createdAt: "2026-11-30T10:30:00Z",
};
const classify = (override: Partial<PullEvidence> = {}) =>
  classifyPulls(complete([{ ...pull, ...override }]), clock).rows[0];

const decodeTimeline = (committedDate: string) =>
  Schema.decodeUnknownSync(PullDetails)({
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefName: "main",
          state: "OPEN",
          timelineItems: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [
              {
                __typename: "PullRequestCommit",
                commit: {
                  oid: head,
                  committedDate,
                  additions: 1,
                  deletions: 0,
                  changedFilesIfAvailable: 1,
                  parents: { totalCount: 1 },
                },
              },
              {
                __typename: "PullRequestReview",
                submittedAt: "2026-11-27T03:29:37Z",
                authorAssociation: "MEMBER",
                author: null,
              },
              {
                __typename: "IssueComment",
                createdAt: "2026-11-27T03:29:37.125Z",
                authorAssociation: "MEMBER",
                author: null,
              },
            ],
          },
        },
      },
    },
  }).data.repository.pullRequest.timelineItems.nodes;

test.each([
  ["2026-11-26T22:29:37.5-05:00", "commit", "2026-11-27T03:29:37.500Z"],
  ["2026-11-26T22:29:37-05:00", "discussion", "2026-11-27T03:29:37.125Z"],
] as const)("orders an offset commit at %s against UTC reviews and comments", (committedDate, kind, at) => {
  const [commit, review, comment] = decodeTimeline(committedDate);
  if (
    commit?.__typename !== "PullRequestCommit" ||
    review?.__typename !== "PullRequestReview" ||
    review.submittedAt === null ||
    comment?.__typename !== "IssueComment"
  )
    throw new Error("Expected a commit, submitted review, and comment");
  const actor = { login: "reviewer", type: "User" };
  const row = classify({
    timeline: complete([
      { kind: "commit", at: commit.commit.committedDate, sha: head, parents: 1, changed: true },
      { kind: "review", at: review.submittedAt, actor, association: review.authorAssociation },
      { kind: "comment", at: comment.createdAt, actor, association: comment.authorAssociation },
    ]),
  });
  expect(row?.lastSubstantive).toEqual({ kind, at });
});

test.each(["2026-02-30T03:29:37Z", "2026-11-26T22:29:37-25:00", "2026-11-26T22:29:37"])(
  "rejects invalid wire timestamp %s",
  (timestamp) =>
    expect(() =>
      Schema.decodeUnknownSync(AttemptJobs)({ total_count: 1, jobs: [{ completed_at: timestamp }] }),
    ).toThrow(Schema.SchemaError),
);

test("canonicalizes REST job completion timestamps as well as GraphQL timeline times", () => {
  const jobs = Schema.decodeUnknownSync(AttemptJobs)({
    total_count: 1,
    jobs: [{ completed_at: "2026-11-27T08:59:37+05:30" }],
  });
  expect(jobs.jobs[0]?.completed_at).toBe("2026-11-27T03:29:37.000Z");
});

test("later base-sync merges and empty commits leave the idle clock at the last content commit", () => {
  const syncAt = "2026-11-30T10:32:00Z";
  const row = classify({
    timeline: complete([
      ...pull.timeline.items,
      { kind: "commit", at: syncAt, sha: prior, parents: 2, changed: true },
      { kind: "commit", at: "2026-11-30T10:33:00Z", sha: "empty", parents: 1, changed: false },
    ]),
  });
  expect(row?.lastSubstantive).toEqual({ kind: "commit", at: substantiveAt });
  expect(row?.idle).toBe("idle");
  expect(row?.baseSyncs).toEqual([{ at: syncAt, sha: prior }]);
});

test("bot comments do not reset the idle clock even with an OWNER association", () => {
  const at = "2026-11-30T10:00:00Z";
  const row = classify({
    timeline: complete([
      ...pull.timeline.items,
      { kind: "comment", at, actor: { login: "github-actions[bot]", type: "Bot" }, association: "OWNER" },
    ]),
  });
  expect(row?.lastSubstantive).toEqual({ kind: "commit", at: substantiveAt });
  expect(row?.botTraffic).toEqual({ count: 1, latestAt: at });
});

test.each([
  ["review", "CONTRIBUTOR", "review"],
  ["comment", "MEMBER", "discussion"],
  ["comment", "CONTRIBUTOR", "commit"],
] as const)("a human %s from a %s counts only when substantive", (kind, association, expected) => {
  const at = "2026-11-30T10:00:00Z";
  const row = classify({
    timeline: complete([
      ...pull.timeline.items,
      { kind, at, association, actor: { login: "reviewer", type: "User" } },
    ]),
  });
  expect(row?.lastSubstantive).toEqual({ kind: expected, at: expected === "commit" ? substantiveAt : at });
});

test("an older CI run is stale, never proof of completed CI on the current head", () => {
  const older = { ...latestRun, headSha: prior };
  const row = classify({ branchRuns: complete([older]) });
  expect(row?.ci).toMatchObject({ state: "stale", run: { headSha: prior }, overdue: "unknown" });
});

test("an old commit date alone cannot establish a head has lacked CI for 24 hours", () => {
  expect(classify()?.ci).toMatchObject({ state: "missing", headSeenAt: null, overdue: "unknown" });
});

test("an old approval-only run is reported as no completed CI after 24 hours", () => {
  const row = classify({ headRuns: complete([{ ...latestRun, conclusion: "action_required" }]) });
  expect(row?.ci).toMatchObject({ state: "head", overdue: true });
});

test("an exact force-push older than 24 hours establishes overdue CI even if no run exists", () => {
  const row = classify({
    timeline: complete([...pull.timeline.items, { kind: "head-force-push", at: substantiveAt, sha: head }]),
  });
  expect(row?.ci).toMatchObject({ state: "missing", overdue: true });
});

test("a synthetic approval run does not hide successful manual CI on the exact head", () => {
  const row = classify({
    headRuns: complete([
      { ...latestRun, id: 44, createdAt: "2026-11-30T11:00:00Z", conclusion: "action_required" },
      latestRun,
    ]),
  });
  expect(row?.ci).toMatchObject({ state: "head", run: { id: 43, conclusion: "success" }, overdue: false });
  expect(row?.lastSubstantive).toEqual({ kind: "commit", at: substantiveAt });
});

test("a complete empty closing-issue response never produces a made-up issue", () => {
  expect(classify()?.linkedIssues).toEqual({ state: "unlinked", items: [] });
});

test("unknown mergeability remains unknown even with successful exact-head CI", () => {
  const row = classify({
    headRuns: complete([latestRun]),
    timeline: complete([
      {
        kind: "commit",
        sha: head,
        at: "2026-11-30T10:00:00Z",
        parents: 1,
        changed: true,
      },
    ]),
  });
  expect(row?.mergeability).toBe("UNKNOWN");
  expect(row?.next.action).toBe("verify-evidence");
  expect(row?.next.text).toContain("mergeability");
});

test("verify-evidence names missing timeline and CI evidence without blaming known mergeability", () => {
  const row = classify({
    mergeability: "MERGEABLE",
    timeline: { state: "truncated", items: [] },
    headRuns: { state: "unknown", items: [] },
  });
  expect(row?.next.action).toBe("verify-evidence");
  expect(row?.next.text).toContain("timeline, CI");
  expect(row?.next.text).not.toContain("mergeability");
});

const repository = { owner: "lando", repo: "v4-preview", slug: "lando/v4-preview" };

test.each(["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const)(
  "rechecks UNKNOWN once and reports %s",
  async (mergeable) => {
    const known = { ...pull, number: 2520, mergeability: "MERGEABLE" } as const;
    const calls: (number | readonly number[])[] = [];
    const result = await refreshMergeability(repository, complete([pull, known]), {
      wait: async (ms) => {
        calls.push(ms);
      },
      lookup: async (_repo, numbers) => {
        calls.push(numbers);
        return {
          pr2519: {
            mergeable,
            state: "OPEN",
            headRefOid: head,
            baseRefOid: pull.recordedBaseSha,
            baseRefName: "main",
          },
        };
      },
    });
    expect(result.items.map((pr) => pr.mergeability)).toEqual([mergeable, "MERGEABLE"]);
    expect(calls).toEqual([3000, [2519]]);
  },
);

test("skips the wait and retry for a known mergeability result", async () => {
  const pulls = complete([{ ...pull, mergeability: "MERGEABLE" }] satisfies PullEvidence[]);
  const result = await refreshMergeability(repository, pulls, {
    wait: async () => {
      throw new Error("Unexpected delay");
    },
    lookup: async () => {
      throw new Error("Unexpected lookup");
    },
  });
  expect(result.items[0]?.mergeability).toBe("MERGEABLE");
});

test("a later successful target run makes a failing head a high-priority retest", () => {
  const success = { id: 44, headSha: prior, completedAt: "2026-11-30T11:30:00Z" };
  const report = classifyPulls(
    complete([
      pull,
      {
        ...pull,
        number: 3457,
        headRuns: complete([{ ...latestRun, conclusion: "failure" }]),
        targetCi: { failedCompletedAt: "2026-11-30T11:00:00Z", successes: complete([success]) },
      },
    ]),
    clock,
  );
  expect(report.rows[0]?.number).toBe(3457);
  expect(report.rows[0]?.targetCi).toMatchObject({ state: "likely-fixed-on-target", success });
  expect(report.rows[0]?.next.action).toBe("retest-current-target");
});

test.each([
  [null, "unknown"],
  ["2026-11-30T12:00:00Z", "no-newer-success"],
  ["2026-11-30T11:30:00Z", "no-newer-success"],
] as const)(
  "a failing attempt completed at %s does not establish target recovery",
  (failedCompletedAt, state) => {
    const row = classify({
      headRuns: complete([{ ...latestRun, conclusion: "failure" }]),
      targetCi: {
        failedCompletedAt,
        successes: complete([{ id: 44, headSha: prior, completedAt: "2026-11-30T11:30:00Z" }]),
      },
    });
    expect(row?.targetCi.state).toBe(state);
    expect(row?.next.action).toBe("check-ci");
  },
);

test("a list or timeline cap stays visible and a truncated timeline cannot establish idle age", () => {
  const report = classifyPulls(
    {
      state: "truncated",
      items: [{ ...pull, timeline: { state: "truncated", items: pull.timeline.items } }],
    },
    clock,
  );
  expect(report.pullList).toBe("truncated");
  expect(report.rows[0]).toMatchObject({
    idle: "unknown",
    lastSubstantive: "unknown",
    evidence: { timeline: "truncated" },
  });
});

test("a merged former base needs pre-retarget proof of the unchanged head", () => {
  const base = {
    branch: "cursor/start-service-flag-9ef7",
    candidates: [{ number: 2454, closed_at: "2026-11-21T17:56:41Z", merged_at: "2026-11-21T17:56:41Z" }],
  };
  const stack = classifyStack({
    ...base,
    placement: { state: "retargeted", behind: 296, sameHeadBeforeRetarget: true },
  });
  expect(stack).toEqual({ state: "merged", number: 2454, branch: base.branch });
  expect(classify({ stack, headRuns: complete([latestRun]), mergeability: "MERGEABLE" })?.next.action).toBe(
    "rebase-stack",
  );
  expect(
    classifyStack({
      ...base,
      placement: { state: "retargeted", behind: 296, sameHeadBeforeRetarget: false },
    }),
  ).toEqual({ state: "unknown" });
});

test("rolling maintenance waits on the exact workflow's open failure issue", () => {
  const issue = { number: 2377, repository: "lando/v4-preview", state: "OPEN" } as const;
  const automation = classifyAutomation({
    rolling: true,
    workflow: "tomcat-bump",
    issues: complete([
      { title: "tomcat-next-bump automation failure", issue: { ...issue, number: 12 } },
      { title: "tomcat-bump automation failure", issue: { ...issue, number: 17, state: "CLOSED" } },
      { title: "tomcat-bump automation failure", issue },
    ]),
  });
  expect(automation).toEqual({ state: "blocked", workflow: "tomcat-bump", issue });
  expect(classify({ automation })?.next.action).toBe("fix-automation");
});

test("actionable findings precede age, then older idle PRs lead the queue", () => {
  const green = { ...pull, headRuns: complete([latestRun]), mergeability: "MERGEABLE" } as const;
  const report = classifyPulls(
    complete([
      green,
      { ...green, number: 13, timeline: complete(), openedAt: "2026-11-21T00:00:00Z" },
      { ...green, number: 12, headRuns: complete(), openedAt: "2026-11-30T00:00:00Z" },
    ]),
    clock,
  );
  expect(report.rows.map(({ number }) => number)).toEqual([12, 13, 2519]);
});

test("an observed overlapping path still warrants checking when the compare caps the file list", () => {
  const row = classify({
    headRuns: complete([latestRun]),
    mergeability: "MERGEABLE",
    behind: 134,
    targetOverlap: { state: "truncated", items: ["scripts/ci-workflows.ts"] },
  });
  expect(row?.next.action).toBe("check-overlap");
});

test("renders untrusted GitHub text as inert code spans in the Markdown table", () => {
  const hostile = "@everyone fixes #1 https://x.test <img src=x> a|b \u202egnp.exe";
  const report = classifyPulls(
    complete([
      {
        ...pull,
        title: hostile,
        author: "@octocat",
        baseBranch: "release|1",
        stack: { state: "merged", number: 7, branch: "feat/@team" },
        targetOverlap: { state: "complete", items: ["docs/<b>.md"] },
      },
    ]),
    clock,
  );
  const [row] = renderMarkdown(report, "lando/v4-preview")
    .split("\n")
    .filter((line) => line.startsWith("| [#2519]"));

  expect(row).toContain("`@everyone fixes #1 https://x.test <img src=x> a\\|b \\u{202e}gnp.exe`");
  expect(row).toContain("(`@octocat`)");
  expect(row).toContain("`release\\|1`: recorded");
  expect(row).toContain("(`feat/@team`)");
  expect(row).toContain("`docs/<b>.md`");
  expect(row).not.toContain("\u202e");
  // The title's pipe cannot split the row: ten cells plus the two outer bars.
  expect(row?.split(/(?<!\\)\|/u)).toHaveLength(12);
});
