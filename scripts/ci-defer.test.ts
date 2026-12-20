import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checklist, prepareBody, repository, runTitle, workflowPath } from "./ci-defer.ts";
import { requestedLiveGuides } from "./request-ci.ts";

const root = resolve(import.meta.dirname, "..");
const sha = "a".repeat(40);
const next = "b".repeat(40);
const source = "## Change\r\n\r\nCI-Defer: live-guides\r\n\r\n- [ ] Review `$(id)`";
const before = prepareBody(source, 42, sha);
const after = before.replace("- [ ]", "- [x]");
const pull = {
  number: 42,
  state: "open",
  draft: true,
  base: { ref: "main" },
  head: { sha, repo: { full_name: repository } },
  body: after,
};
const stale = { ...pull, head: { ...pull.head, sha: next } };
const ineligible = [
  { ...pull, draft: false },
  { ...pull, state: "closed" },
  { ...pull, base: { ref: "other" } },
  { ...pull, head: { sha, repo: null } },
  { ...pull, head: { sha, repo: { full_name: "someone/fork" } } },
];
const edit = {
  action: "edited",
  repository: { full_name: repository },
  sender: { login: "reviewer", type: "User" },
  changes: { body: { from: before } },
  pull_request: pull,
};

test("replaces one line, preserves surrounding work and only resets after a push", () => {
  expect(before).toBe(source.replace("CI-Defer: live-guides", checklist(42, sha).replaceAll("\n", "\r\n")));
  expect(before).toContain("<details>\r\n<summary>Run optional CI early · aaaaaaa</summary>");
  expect(before).toContain("- [ ] **Live guides**");
  expect(before).toContain("https://github.com/lando/v4-preview/pull/42/checks");
  expect(prepareBody(after, 42, sha)).toBe(after);
  expect(prepareBody(after, 42, next)).toBe(prepareBody(source, 42, next));
  expect(prepareBody("Description", 42, sha)).toBe(`Description\n\n${checklist(42, sha)}`);
  for (const bad of [
    `${source}\nCI-Defer: live-guides`,
    "CI-Defer: provider",
    before + before,
    after.replace("Live guides", "Other"),
  ])
    expect(() => prepareBody(bad, 42, sha)).toThrow();
});

test("only recognizes fresh unchecked-to-checked transitions in the exact managed section", () => {
  const request = (from: string, body: string) =>
    requestedLiveGuides(
      { ...edit, changes: { body: { from } }, pull_request: { ...pull, body } },
      "reviewer",
    );
  expect(request(before, after)).toBeTrue();
  expect(request(before, after.replace("[x]", "[X]"))).toBeTrue();
  for (const [from, body] of [
    [after, before],
    [after, `${after} unrelated`],
    [before, before.replace(" ] Review", "x] Review")],
    [source, after],
    [before, after.replace("live-guides", "$(whoami)")],
    [before, after + after],
    [before, after.replace("Live guides", "Run arbitrary code")],
    [before, after.replace(sha, next)],
    [before, after.replace("/42/", "/43/")],
  ] as const)
    expect(request(from, body)).toBeFalse();
  for (const pr of [...ineligible, stale])
    expect(requestedLiveGuides({ ...edit, pull_request: pr }, "reviewer")).toBeFalse();
  expect(requestedLiveGuides({ ...edit, changes: {} }, "reviewer")).toBeFalse();
  expect(requestedLiveGuides(edit, "someone-else")).toBeFalse();
  expect(requestedLiveGuides({ ...edit, action: "synchronize" }, "reviewer")).toBeFalse();
});

test("the command and Actions listener use fixed GitHub routes, verify permission and deduplicate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ci-defer-"));
  try {
    const gh = join(dir, "gh");
    await Bun.write(
      gh,
      `#!/usr/bin/env bun
const [api,flag,host,path,...args] = Bun.argv.slice(2);
if(api !== "api" || flag !== "--hostname" || host !== "github.com") process.exit(1);
const root = process.env.FAKE_ROOT + "/";
const repo = "repos/lando/v4-preview";
const routes = {
  [repo+"/collaborators/reviewer/permission"]: "permission",
  [repo+"/collaborators/second/permission"]: "second",
  [repo+"/actions/runs/99"]: "run",
  [repo+"/actions/runs/99/attempts/1"]: "attempt",
  [repo+"/actions/artifacts?name=ci-defer-42-${sha}-live-guides"]: "receipts",
  [repo+"/pulls/42"]: "pr",
};
if(args.length) {
  if(path!==repo+"/pulls/42" || args.join(" ")!=="--method PATCH --input -") process.exit(1);
  await Bun.write(root+"patch",await Bun.stdin.text());
}
if(path===repo) {
  const {permission}=await Bun.file(root+"permission").json();
  console.log(JSON.stringify({permissions:{push:permission==="write"}}));
} else {
  if(!routes[path]) process.exit(1);
  console.log(await Bun.file(root+routes[path]).text());
}
`,
    );
    await chmod(gh, 0o755);
    const write = (file: string, data: unknown) => Bun.write(join(dir, file), JSON.stringify(data));
    const run = (args: string[], cwd: string, expected = 0, env: Record<string, string> = {}) => {
      const result = Bun.spawnSync([process.execPath, "run", ...args], {
        cwd,
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          FAKE_ROOT: dir,
          GITHUB_ACTOR: "reviewer",
          GITHUB_EVENT_PATH: join(dir, "event"),
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_TRIGGERING_ACTOR: "reviewer",
          ...env,
          GITHUB_OUTPUT: join(dir, "output"),
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
        },
      });
      expect(result.exitCode, result.stderr.toString()).toBe(expected);
      return result.stdout.toString();
    };
    await write("pr", { ...pull, body: source });
    await write("permission", { permission: "read" });
    run(["ci-defer", "42"], root, 1);
    await write("permission", { permission: "write" });
    for (const pr of ineligible) {
      await write("pr", pr);
      run(["ci-defer", "42"], root, 1);
    }
    expect(await Bun.file(join(dir, "patch")).exists()).toBeFalse();
    await write("pr", { ...pull, body: source });
    expect(run(["ci-defer", "42"], root)).toContain("pull/42");
    expect(await Bun.file(join(dir, "patch")).json()).toEqual({ body: before });
    await write("event", edit);
    await write("pr", pull);
    await write("permission", { permission: "read" });
    const script = join(root, "scripts/request-ci.ts");
    const listen = async (env: Record<string, string> = {}, expected = 0, verify = false) => {
      await Bun.write(join(dir, "summary"), "");
      await Bun.write(join(dir, "output"), "");
      run(verify ? [script, "--verify"] : [script], dir, expected, env);
      return {
        output: await Bun.file(join(dir, "output")).text(),
        summary: await Bun.file(join(dir, "summary")).text(),
      };
    };
    expect((await listen()).summary).toContain("Write access");
    await write("permission", { permission: "write" });
    for (const pr of [...ineligible, stale, { ...pull, body: before }]) {
      await write("pr", pr);
      expect((await listen()).output).toBe("");
    }

    // The description changed after the click, but the requested section is intact.
    await write("pr", { ...pull, body: `New context\n${after}\nMore notes` });
    await write("receipts", { artifacts: [] });
    const name = `ci-defer-42-${sha}-live-guides`;
    const first = await listen({ GITHUB_RUN_ID: "99" });
    expect(first.output).toBe(`receipt=${name}\nlive-guides=true\n`);
    expect(first.summary).toContain("/actions/runs/99");
    expect(await Bun.file(join(dir, "live-guides.txt")).text()).toBe(`${sha}\n`);

    const original = {
      id: 99,
      event: "pull_request",
      path: workflowPath,
      display_title: runTitle(42, sha),
      conclusion: null,
    };
    await write("receipts", { artifacts: [{ name, expired: false, workflow_run: { id: 99 } }] });
    for (const [conclusion, message] of [
      [null, "queued or running"],
      ["success", "passed"],
      ["failure", "Re-run all jobs"],
      ["cancelled", "Re-run all jobs"],
    ] as const) {
      await write("run", { ...original, conclusion });
      const duplicate = await listen();
      expect(duplicate.output).toBe("");
      expect(duplicate.summary).toContain("/actions/runs/99");
      expect(duplicate.summary).toContain(message);
    }
    for (const invalid of [
      { path: "another.yml" },
      { event: "push" },
      { display_title: runTitle(42, next) },
    ]) {
      await write("run", { ...original, ...invalid });
      expect((await listen({}, 1)).output).toBe("");
    }
    await write("run", original);
    const retry = { GITHUB_RUN_ID: "99", GITHUB_RUN_ATTEMPT: "2", GITHUB_TRIGGERING_ACTOR: "second" };
    await write("second", { permission: "read" });
    expect((await listen(retry)).output).toBe("");
    expect((await listen(retry, 1, true)).summary).toContain("Write access");
    await write("second", { permission: "admin" });
    for (const conclusion of ["failure", "cancelled", "timed_out", "success"]) {
      await write("attempt", { conclusion });
      expect((await listen(retry)).output).toBe(conclusion === "success" ? "" : "live-guides=true\n");
    }
    // A failed-jobs-only rerun may reuse preparation without executing the listener again.
    await listen(retry, 0, true);
    for (const pr of ineligible) {
      await write("pr", pr);
      expect((await listen(retry, 1, true)).summary).toContain("Only open drafts");
    }
    await write("pr", stale);
    expect((await listen(retry)).output).toBe("");
    expect((await listen(retry, 1, true)).summary).toContain("new commit");
    await write("pr", pull);
    await write("permission", { permission: "read" });
    expect((await listen(retry, 1, true)).summary).toContain("Write access");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("only the optional workflow listens for edits and runs the shared shards with read access", async () => {
  const workflow = await Bun.file(join(root, workflowPath)).text();
  type Step = {
    uses?: string;
    name?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
  };
  type Job = { needs?: string; if?: string; "timeout-minutes"?: number; steps: Step[] };
  const {
    on,
    jobs,
    "run-name": title,
  } = Bun.YAML.parse(workflow) as {
    on: unknown;
    jobs: Record<string, Job>;
    "run-name": string;
  };
  expect(title).toBe(
    runTitle("${{ github.event.pull_request.number }}", "${{ github.event.pull_request.head.sha }}"),
  );
  expect(on).toEqual({ pull_request: { branches: ["main"], types: ["edited"] } });
  expect(Object.keys(jobs)).toEqual(["request", "prepare-guides", "optional-live-guides"]);
  expect(jobs["prepare-guides"]?.if).toBe("needs.request.outputs.live-guides == 'true'");
  expect(jobs["optional-live-guides"]?.needs).toBe("prepare-guides");
  expect(jobs["optional-live-guides"]?.["timeout-minutes"]).toBe(90);
  expect(workflow.match(/persist-credentials: false/g)).toHaveLength(5);
  expect(jobs.request?.steps[0]?.with?.ref).toBe("${{ github.event.pull_request.base.sha }}");
  expect(jobs.request?.if).toContain("github.event.pull_request.draft");
  expect(jobs.request?.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  expect(jobs.request?.if).not.toContain("run_attempt");
  expect(jobs.request?.steps.some((step) => step.uses?.startsWith("./"))).toBeFalse();
  for (const job of ["prepare-guides", "optional-live-guides"]) {
    const steps = jobs[job]?.steps ?? [];
    const validation = steps.findIndex((step) => step.run === "bun run scripts/request-ci.ts --verify");
    expect(steps[0]?.with?.ref).toBe("${{ github.event.pull_request.base.sha }}");
    expect(validation).toBeGreaterThan(0);
    expect(steps.filter((step) => step.env?.GH_TOKEN)).toHaveLength(1);
    expect(steps[validation]?.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(steps[validation + 1]?.with?.ref).toBe("${{ github.event.pull_request.head.sha }}");
    const setup = steps.findIndex((step) => step.uses?.startsWith("./"));
    expect(setup).toBeGreaterThan(validation + 1);
    expect(steps[setup]?.uses).toBe("./.github/actions/setup-ci");
    expect(steps[setup]?.with).toMatchObject({ "isolate-roots": "true", codegen: "true" });
    const provider = steps.find((step) => step.uses === "./.github/actions/setup-linux-provider");
    expect(provider?.with?.["bundle-mode"]).toBe(job === "prepare-guides" ? "cache-or-assemble" : "artifact");
  }
  const shards = jobs["optional-live-guides"]?.steps ?? [];
  const history = shards.findIndex((step) => step.name === "Verify changed guide history");
  expect(shards[history - 1]?.with?.["fetch-depth"]).toBe(0);
  expect(shards[history + 1]?.with?.["download-binary"]).toBe("linux-x64");
  const commits = {
    CI_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    CI_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  };
  expect(shards[history]?.env).toEqual(commits);
  expect(shards.find((step) => step.run?.includes("--include-changed"))?.env).toMatchObject(commits);
  expect(shards[history]?.run).toContain('git merge-base "$CI_BASE_SHA" "$CI_HEAD_SHA"');
  expect(shards[history]?.run).toContain("exit 1");
  expect(workflow).toContain("queue: max");
  expect(workflow).toContain("--smoke-e2e --include-changed --include-deferred --shard=");
  expect(workflow).not.toMatch(
    /: write|secrets\.|pull_request_target|workflow_dispatch|run: .*github.event.pull_request.body/,
  );
  expect(await Bun.file(join(root, ".github/workflows/ci.yml")).text()).not.toContain("types: [edited]");
});
