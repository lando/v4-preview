import { expect, test } from "bun:test";
import { isMapping } from "@actions/workflow-parser";
import { Effect } from "effect";
import { type EventRequest, selectEvent } from "../src/events/index.ts";
import { coerceInputs } from "../src/events/inputs.ts";
import { parseWorkflowLanguage } from "../src/language/parse.ts";
import { tokenSource } from "../src/language/template.ts";
import { planWorkflows } from "../src/operations.ts";
import { workflowEventTriggers } from "../src/planning/events.ts";
import { repository } from "./fixtures.ts";

const workflow = async (on: string) => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      `on:\n${on}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo build\n`,
    ),
  );
  const token = isMapping(parsed.token) ? parsed.token.find("on") : undefined;
  return {
    triggers: workflowEventTriggers(parsed),
    source: tokenSource(token ?? parsed.token, "ci.yml"),
  };
};
const decide = async (on: string, request: EventRequest) => {
  const { triggers, source } = await workflow(on);
  return selectEvent(triggers, request, source);
};
const push = (ref: string, changedFiles?: readonly string[]): EventRequest => ({
  name: "push",
  ref,
  ...(changedFiles === undefined ? {} : { changedFiles }),
});
const pullRequest = (
  baseRef: string,
  activity = "opened",
  changedFiles?: readonly string[],
): EventRequest => ({
  name: "pull_request",
  baseRef,
  activity,
  ...(changedFiles === undefined ? {} : { changedFiles }),
});

test.each([
  ["event-matched", "  push:\n    branches: [main]", push("refs/heads/main"), "matched", 2],
  ["event-not-declared", "  pull_request:", push("refs/heads/main"), "not-matched", 2],
  ["branch-filter", "  push:\n    branches: [main]", push("refs/heads/dev"), "not-matched", 3],
  ["branch-ignore", "  push:\n    branches-ignore: [dev]", push("refs/heads/dev"), "not-matched", 3],
  ["tag-filter", "  push:\n    tags: ['v2*']", push("refs/tags/v1.0"), "not-matched", 3],
  ["tag-ignore", "  push:\n    tags-ignore: ['v1*']", push("refs/tags/v1.0"), "not-matched", 3],
  ["ref-kind", "  push:\n    branches: [main]", push("refs/tags/v1"), "not-matched", 3],
  ["path-filter", "  push:\n    paths: ['docs/**']", push("refs/heads/main", ["src/a.ts"]), "not-matched", 3],
  [
    "path-ignore",
    "  push:\n    paths-ignore: ['docs/**']",
    push("refs/heads/main", ["docs/a.md"]),
    "not-matched",
    3,
  ],
  ["activity-filter", "  pull_request:\n    types: [closed]", pullRequest("main"), "not-matched", 3],
  [
    "schedule-not-declared",
    "  schedule:\n    - cron: '0 0 * * *'",
    { name: "schedule", schedule: "5 4 * * *" },
    "not-matched",
    2,
  ],
  ["changed-files-required", "  push:\n    paths: ['src/**']", push("refs/heads/main"), "undetermined", 3],
  ["schedule-required", "  schedule:\n    - cron: '0 0 * * *'", { name: "schedule" }, "undetermined", 2],
  ["filter-unsupported", "  push:\n    branches: ['[z-a]']", push("refs/heads/main"), "undetermined", 3],
] as const)("%s names the deciding declaration", async (reason, on, request, status, line) => {
  const decision = await decide(on, request);
  expect(decision).toMatchObject({ status, reason, source: { file: "ci.yml", line } });
  if (decision.status === "undetermined") expect(decision.remediation.length).toBeGreaterThan(0);
});

test("tag pushes skip path filters while branch pushes need the changed files", async () => {
  const on = "  push:\n    tags: ['v*']\n    branches: [main]\n    paths: ['src/**']";
  expect((await decide(on, push("refs/tags/v1"))).status).toBe("matched");
  expect((await decide(on, push("refs/heads/main"))).reason).toBe("changed-files-required");
  expect((await decide(on, push("refs/heads/main", ["src/a.ts"]))).status).toBe("matched");
});

test("a known empty diff is decided, an unknown diff is not", async () => {
  expect((await decide("  push:\n    paths: ['src/**']", push("refs/heads/main", []))).reason).toBe(
    "path-filter",
  );
  expect((await decide("  push:\n    paths-ignore: ['docs/**']", push("refs/heads/main", []))).reason).toBe(
    "path-ignore",
  );
  expect((await decide("  push:\n    paths-ignore: ['docs/**']", push("refs/heads/main"))).reason).toBe(
    "changed-files-required",
  );
});

test("pull_request branch filters match the base branch and default activities apply", async () => {
  const on = "  pull_request:\n    branches: [main]";
  expect((await decide(on, pullRequest("main"))).status).toBe("matched");
  expect((await decide(on, pullRequest("feature"))).reason).toBe("branch-filter");
  for (const activity of ["opened", "synchronize", "reopened"])
    expect((await decide(on, pullRequest("main", activity))).status).toBe("matched");
  expect((await decide(on, pullRequest("main", "closed"))).reason).toBe("activity-filter");
  expect((await decide("  pull_request:\n    types: [closed]", pullRequest("main", "closed"))).status).toBe(
    "matched",
  );
});

test("events the local planner does not model are kept and do not block a modeled match", async () => {
  const on = "  push:\n  release:\n    types: [published]\n  issues:";
  const { triggers } = await workflow(on);
  expect(triggers.map((trigger) => trigger.name)).toEqual(["push", "release", "issues"]);
  expect((await decide(on, push("refs/heads/main"))).status).toBe("matched");
});

test("schedule matches a declared cron exactly, including one with a timezone", async () => {
  const on = "  schedule:\n    - cron: '0 12 * * 1'\n    - cron: '30 8 * * *'\n      timezone: Europe/Paris";
  expect((await decide(on, { name: "schedule", schedule: "30 8 * * *" })).status).toBe("matched");
  expect((await decide(on, { name: "schedule", schedule: "0 12 * * 1" })).status).toBe("matched");
  expect((await decide(on, { name: "schedule", schedule: "0 12 * * *" })).reason).toBe(
    "schedule-not-declared",
  );
});

// GitHub's filter pattern cheat sheet:
// https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet
const branchGoldens: readonly (readonly [readonly string[], string, boolean])[] = [
  [["feature/*"], "feature/my-branch", true],
  [["feature/*"], "feature/your/branch", false],
  [["feature/**"], "feature/mona/the/octocat", true],
  [["main", "releases/mona-the-octocat"], "releases/mona-the-octocat", true],
  [["*"], "main", true],
  [["*"], "releases/a", false],
  [["**"], "all/the/branches", true],
  [["*feature"], "mona-feature", true],
  [["v2*"], "v2.9", true],
  [["v[12].[0-9]+.[0-9]+"], "v1.10.1", true],
  [["v[12].[0-9]+.[0-9]+"], "v2.0.0", true],
  [["v[12].[0-9]+.[0-9]+"], "v3.0.0", false],
  [["v[12].[0-9]+.[0-9]+"], "v1..1", false],
  [["releases/**-alpha"], "releases/beta/3-alpha", true],
  [["releases/**", "!releases/**-alpha"], "releases/beta/3-alpha", false],
  [["releases/**", "!releases/**-alpha"], "releases/10", true],
  [["feature\\*"], "feature*", true],
  [["feature\\*"], "feature-a", false],
];
const pathGoldens: readonly (readonly [readonly string[], string, boolean])[] = [
  [["*"], "README.md", true],
  [["*"], "docs/README.md", false],
  [["*.jsx?"], "page.js", true],
  [["*.jsx?"], "page.jsx", true],
  [["*.jsx?"], "page.jsxx", false],
  [["**.js"], "src/js/app.js", true],
  [["docs/*"], "docs/file.txt", true],
  [["docs/*"], "docs/a/file.txt", false],
  [["docs/**"], "docs/mona/octocat.txt", true],
  [["docs/**/*.md"], "docs/README.md", true],
  [["docs/**/*.md"], "docs/mona/hello-world.md", true],
  [["**/docs/**"], "docs/hello.md", true],
  [["**/docs/**"], "space/docs/plan/space.doc", true],
  [["**/README.md"], "README.md", true],
  [["**/README.md"], "js/README.md", true],
  [["**/*src/**"], "a/src/app.js", true],
  [["**/*src/**"], "my-src/code/js/app.js", true],
  [["**/*-post.md"], "path/their-post.md", true],
  [["**/migrate-*.sql"], "db/sept/migrate-v1.sql", true],
  [["*.md", "!README.md"], "hello.md", true],
  [["*.md", "!README.md"], "README.md", false],
  [["*.md", "!README.md", "README*"], "README.doc", true],
  [["*.md", "!README.md", "README*"], "README.md", true],
  [["[CB]at.txt"], "Bat.txt", true],
  [["[CB]at.txt"], "Hat.txt", false],
  [["[1-2]00.txt"], "200.txt", true],
];
test.each(branchGoldens)("branches %j against %s matches: %s", async (patterns, branch, matched) => {
  const decision = await decide(
    `  push:\n    branches: ${JSON.stringify(patterns)}`,
    push(`refs/heads/${branch}`),
  );
  expect(decision.status).toBe(matched ? "matched" : "not-matched");
});
test.each(pathGoldens)("paths %j against %s matches: %s", async (patterns, file, matched) => {
  const decision = await decide(
    `  push:\n    paths: ${JSON.stringify(patterns)}`,
    push("refs/heads/main", [file]),
  );
  expect(decision.status).toBe(matched ? "matched" : "not-matched");
});
test.each(["a\\", "x[]", "?a", "a++", "a***", "[z-a]"])(
  "pattern %s outside the grammar leaves the filter undetermined",
  async (pattern) => {
    const decision = await decide(
      `  push:\n    branches: [${JSON.stringify(pattern)}]`,
      push("refs/heads/main"),
    );
    expect(decision).toMatchObject({ status: "undetermined", reason: "filter-unsupported" });
  },
);
test.each(["branches", "branches-ignore", "tags", "tags-ignore", "paths", "paths-ignore"])(
  "an empty %s list is left to GitHub whatever the changed files",
  async (key) => {
    const ref = key.startsWith("tags") ? "refs/tags/v1" : "refs/heads/main";
    for (const changedFiles of [undefined, [], ["src/a.ts"]]) {
      const decision = await decide(`  push:\n    ${key}: []`, push(ref, changedFiles));
      expect(decision).toMatchObject({ status: "undetermined", reason: "filter-unsupported" });
    }
  },
);
test("an unsupported path pattern is still decided by a known-empty diff", async () => {
  const on = (key: string) => `  push:\n    ${key}: ['[z-a]']`;
  expect((await decide(on("paths"), push("refs/heads/main"))).reason).toBe("changed-files-required");
  expect((await decide(on("paths"), push("refs/heads/main", []))).reason).toBe("path-filter");
  expect((await decide(on("paths-ignore"), push("refs/heads/main", []))).reason).toBe("path-ignore");
  expect((await decide(on("paths"), push("refs/heads/main", ["src/a.ts"]))).reason).toBe(
    "filter-unsupported",
  );
});
test("an expensive pattern stops at the work budget instead of running unbounded", async () => {
  const pattern = `${"*a".repeat(255)}b`;
  const decision = await decide(
    `  push:\n    branches: ['${pattern}']`,
    push(`refs/heads/${"a".repeat(4090)}`),
  );
  expect(decision).toMatchObject({ status: "undetermined", reason: "filter-unsupported" });
});

test("dispatch inputs coerce to their declared types and name the failing input", async () => {
  const { triggers } = await workflow(
    "  workflow_dispatch:\n    inputs:\n      dry:\n        type: boolean\n        required: true\n      level:\n        type: choice\n        options: [low, high]\n        default: low\n      count:\n        type: number\n      note:\n        description: free text",
  );
  const trigger = triggers[0];
  if (trigger === undefined) throw new Error("expected a dispatch trigger");
  expect(
    coerceInputs(
      trigger,
      new Map([
        ["dry", "true"],
        ["count", "3"],
      ]),
    ),
  ).toEqual({
    status: "coerced",
    inputs: { dry: true, level: "low", count: 3, note: "" },
  });
  expect(coerceInputs(trigger, new Map([["dry", "yes"]]))).toEqual({
    status: "invalid",
    input: "dry",
    problem: "type",
  });
  expect(
    coerceInputs(
      trigger,
      new Map([
        ["dry", "false"],
        ["level", "medium"],
      ]),
    ),
  ).toMatchObject({
    input: "level",
    problem: "choice",
  });
  expect(coerceInputs(trigger, new Map())).toMatchObject({ input: "dry", problem: "required" });
  expect(
    coerceInputs(
      trigger,
      new Map([
        ["dry", "true"],
        ["other", "x"],
      ]),
    ),
  ).toMatchObject({
    input: "other",
    problem: "unknown",
  });
});

const selected = ".github/workflows/select.yml";
const withCondition = (on: string, condition: string) => `on:
  ${on}
jobs:
  check:
    if: ${condition}
    runs-on: ubuntu-latest
    steps:
      - run: exit 99
`;
test("supplied caller payload stays separate from typed workflow_call inputs", async () => {
  const content = withCondition(
    "workflow_call:\n    inputs:\n      dry:\n        type: boolean\n        required: true",
    "inputs.dry && github.event.inputs.dry == 'caller'",
  );
  await using repo = await repository({ "select.yml": content });
  const eventPath = `${repo.root}/event.json`;
  await Bun.write(eventPath, JSON.stringify({ inputs: { dry: "caller" } }));
  const options = {
    root: repo.root,
    workflow: selected,
    event: "workflow_call",
    inputs: ["dry=true"],
  } as const;
  const supplied = await Effect.runPromise(planWorkflows({ ...options, eventPath }));
  expect(supplied.event.mode).toBe("supplied");
  expect(supplied.workflows[0]?.jobs[0]?.condition.status).toBe("always");
  const simulated = await Effect.runPromise(planWorkflows(options));
  expect(simulated.event.mode).toBe("simulated");
  expect(simulated.workflows[0]?.jobs[0]?.condition.status).toBe("runtime");
});
test("pull request head_ref uses the supplied head while filters select the base", async () => {
  await using repo = await repository({
    "select.yml": withCondition("pull_request:\n    branches: [main]", "github.head_ref == 'feature'"),
  });
  const eventPath = `${repo.root}/event.json`;
  await Bun.write(
    eventPath,
    JSON.stringify({ action: "opened", pull_request: { base: { ref: "main" }, head: { ref: "feature" } } }),
  );
  const options = { root: repo.root, event: "pull_request", eventPath } as const;
  const plan = await Effect.runPromise(planWorkflows(options));
  expect(plan.event).not.toHaveProperty("head_ref");
  expect(plan.workflows[0]?.jobs[0]?.condition.status).toBe("always");
  expect(
    await Effect.runPromise(Effect.flip(planWorkflows({ ...options, assume: ["github.head_ref=other"] }))),
  ).toMatchObject({ reason: "assume-conflict" });
});
test.each(["workflow_dispatch", "workflow_call"] as const)(
  "locates invalid %s inputs at the authored key",
  async (event) => {
    await using repo = await repository({
      "select.yml": withCondition(
        `${event}:\n    inputs:\n      dry:\n        type: boolean\n        required: true`,
        "inputs.dry",
      ),
    });
    for (const inputs of [[], ["dry=PRIVATE_VALUE"], ["other=PRIVATE_VALUE"]]) {
      const failure = await Effect.runPromise(
        Effect.flip(planWorkflows({ root: repo.root, workflow: selected, event, inputs })),
      );
      expect(failure).toMatchObject({
        reason: "input-invalid",
        remediation: expect.stringContaining(
          inputs[0]?.startsWith("other") ? `${selected}:2:3` : `${selected}:4:7`,
        ),
      });
      expect(JSON.stringify(failure)).not.toContain("PRIVATE_VALUE");
    }
  },
);
test.each([
  ["empty action", { action: "" }],
  ["non-object base", { pull_request: { base: 42 } }],
  ["non-string head ref", { pull_request: { head: { ref: 123 } } }],
] as const)("rejects malformed supplied PR field %s", async (_label, payload) => {
  await using repo = await repository({});
  const eventPath = `${repo.root}/event.json`;
  await Bun.write(eventPath, JSON.stringify(payload));
  const result = await Effect.runPromise(
    Effect.result(planWorkflows({ root: repo.root, event: "pull_request", baseRef: "main", eventPath })),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "event-payload-invalid" } });
});

test.each([
  ["push ref", "ref-required", { name: "push" }],
  ["PR activity", "invalid-options", { name: "pull_request", baseRef: "main" }],
  ["PR base", "base-ref-required", { name: "pull_request", activity: "opened" }],
] as const)("refuses a missing %s at the declared trigger", async (_field, reason, request) => {
  expect(await decide(`  ${request.name}:`, request)).toMatchObject({
    status: "invalid",
    reason,
    source: { file: "ci.yml", line: 2, column: 3 },
  });
});
