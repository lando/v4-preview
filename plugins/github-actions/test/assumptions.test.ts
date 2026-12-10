import { expect, it } from "bun:test";
import { Effect } from "effect";
import { parseWorkflowLanguage } from "../src/language/parse.ts";
import { planWorkflows } from "../src/operations.ts";
import { admitAssumptions, assumeJobs } from "../src/plan-assume.ts";
import { renderPlan } from "../src/plan-render.ts";
import type { PlanWorkflowsOptions, PlannedJob } from "../src/plan-schema.ts";
import { repository } from "./fixtures.ts";

const workflow = ".github/workflows/ci.yml";
const job = (id: string, extra = "") =>
  `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: echo ${id}\n`;
const plan = async (jobs: string, options: Partial<PlanWorkflowsOptions> = {}) => {
  await using repo = await repository({ "ci.yml": `on: [push, pull_request]\njobs:\n${jobs}` });
  return await Effect.runPromise(
    planWorkflows({ root: repo.root, workflow, event: "push", ref: "main", ...options }),
  );
};
const rows = async (jobs: string, assume: readonly string[]) => {
  const report = await plan(jobs, { assume });
  return Object.fromEntries(
    (report.workflows[0]?.jobs ?? []).map((row): [string, PlannedJob] => [row.id, row]),
  );
};
const refusal = async (jobs: string, options: Partial<PlanWorkflowsOptions>) => {
  await using repo = await repository({ "ci.yml": `on: [push, pull_request]\njobs:\n${jobs}` });
  return await Effect.runPromise(
    Effect.flip(planWorkflows({ root: repo.root, workflow, event: "push", ref: "main", ...options })),
  );
};

it("runs a failure() descendant of an assumed failure through the skipped job between them", async () => {
  const planned = await rows(
    job("build") + job("test", "    needs: build\n") + job("report", "    needs: test\n    if: failure()\n"),
    ["needs.build.result=failure"],
  );
  expect(planned.test?.condition).toMatchObject({ status: "never", assumed: true });
  expect(planned.report?.condition).toMatchObject({ status: "always", assumed: true });
});

it("skips the default-gated job below an always() job when an ancestor failed", async () => {
  const report = await plan(
    job("build") +
      job("cleanup", "    needs: build\n    if: always()\n") +
      job("publish", "    needs: cleanup\n"),
    { assume: ["needs.build.result=failure"] },
  );
  const [, cleanup, publish] = report.workflows[0]?.jobs ?? [];
  expect(cleanup?.condition).toEqual({ status: "always", source: expect.anything() });
  expect(publish?.condition).toEqual({
    status: "never",
    assumed: true,
    because: [{ job: "build", result: "failure" }],
  });
  expect(renderPlan(report)).toContain("  publish  skipped: build did not succeed  (assumed)\n");
});

it("never infers success from job-level continue-on-error", async () => {
  const jobs =
    job("flaky", "    continue-on-error: true\n") +
    job("after", "    needs: flaky\n") +
    job("rescue", "    needs: flaky\n    if: failure()\n");
  expect((await rows(jobs, [])).after?.condition.status).toBe("when-needs-succeed");
  const failed = await rows(jobs, ["needs.flaky.result=failure"]);
  expect(failed.after?.condition).toEqual({
    status: "never",
    assumed: true,
    because: [{ job: "flaky", result: "failure" }],
  });
  expect(failed.rescue?.condition).toMatchObject({ status: "always", assumed: true });
});

it("keeps what-if provenance on every job an assumed skip reaches", async () => {
  const planned = await rows(
    job("gate", "    if: vars.RUN == 'yes'\n") +
      job("child", "    needs: gate\n") +
      job("grandchild", "    needs: child\n"),
    ["needs.gate.result=skipped"],
  );
  expect([planned.child?.condition, planned.grandchild?.condition]).toEqual([
    { status: "never", assumed: true, because: [{ job: "gate", result: "skipped" }] },
    { status: "never", assumed: true, because: [{ job: "child", result: "skipped" }] },
  ]);
  expect(planned.gate?.condition.assumed).toBeUndefined();
});

it("leaves every unassumed output unknown", async () => {
  const planned = await rows(
    job("pick", "    outputs:\n      p: x\n      q: y\n") +
      job(
        "use",
        "    needs: pick\n    if: always() && needs.pick.outputs.p == 'x' && needs.pick.outputs.q == 'y'\n",
      ),
    ["needs.pick.outputs.p=x"],
  );
  expect(planned.use?.condition).toMatchObject({
    status: "runtime",
    depends: ["needs"],
    references: ["needs.pick.outputs.q"],
  });
});

it("marks only the decisions that read an assumption", async () => {
  const planned = await rows(
    job("pick", "    outputs:\n      p: x\n") +
      job(
        "dev-only",
        "    needs: pick\n    if: github.ref == 'refs/heads/dev' && needs.pick.outputs.p == 'x'\n",
      ) +
      job("reads", "    needs: pick\n    if: always() && needs.pick.outputs.p == 'x'\n") +
      job(
        "matrix",
        "    needs: pick\n    if: always()\n    strategy:\n      matrix:\n        v: ${{ fromJSON(needs.pick.outputs.p) }}\n",
      ),
    ["needs.pick.outputs.p=[1, 2]"],
  );
  expect(planned["dev-only"]?.condition).toEqual({ status: "never", source: expect.anything() });
  expect(planned.reads?.condition).toMatchObject({ status: "never", assumed: true });
  expect(planned.matrix?.condition.assumed).toBeUndefined();
  expect(planned.matrix?.strategy).toMatchObject({ status: "known", assumed: true });
  expect(planned.matrix?.legs.map((leg) => [leg.matrix, leg.assumed])).toEqual([
    [{ v: 1 }, true],
    [{ v: 2 }, true],
  ]);
});

it("assumes allowlisted github facts and says the report is a what-if", async () => {
  const report = await plan(job("deps", "    if: github.actor != 'dependabot[bot]'\n") + job("plain"), {
    assume: ["github.actor=dependabot[bot]"],
  });
  expect(report.event.assumptions).toEqual(["github.actor"]);
  expect(report.workflows[0]?.jobs[0]?.condition).toMatchObject({ status: "never", assumed: true });
  const output = renderPlan(report);
  expect(output).toContain("Assuming github.actor.");
  expect(output).toContain("  deps   skipped: condition is false  (assumed)");
  expect(output).toContain("  plain  ubuntu-latest\n");
  expect(JSON.stringify(report)).not.toContain("dependabot");
});

it.each([
  ["invalid-assume-flag", { assume: ["needs.build.result"] }],
  ["invalid-assume-flag", { assume: ["needs.build.result=passed"] }],
  ["invalid-assume-flag", { assume: ["needs.build.outputs=x"] }],
  ["invalid-assume-flag", { assume: ["github.token=x"] }],
  ["invalid-assume-flag", { assume: ["vars.X=y"] }],
  ["invalid-assume-flag", { assume: ["github.constructor=x"] }],
  ["invalid-assume-flag", { assume: ["github.toString=x"] }],
  ["invalid-assume-flag", { assume: ["github.__proto__={}"] }],
  ["invalid-assume-flag", { assume: ["github.hasOwnProperty=x"] }],
  ["duplicate-assumption", { assume: ["needs.build.result=success", "NEEDS.build.Result=failure"] }],
  ["assume-not-applicable", { assume: ["github.head_ref=feature"] }],
  ["assume-undeclared", { assume: ["needs.missing.result=success"] }],
  ["assume-undeclared", { assume: ["needs.build.outputs.undeclared=x"] }],
  ["assume-conflict", { assume: ["needs.build.result=skipped", "needs.build.outputs.out=x"] }],
  ["assume-conflict", { assume: ["needs.off.result=success"] }],
  ["assume-conflict", { assume: ["needs.build.result=skipped"] }],
] as const)("refuses %s", async (reason, options) => {
  const error = await refusal(
    job("build", "    outputs:\n      out: x\n") + job("off", "    if: false\n"),
    options,
  );
  expect(error).toMatchObject({ _tag: "GithubActionsPlanError", reason, assumption: expect.any(String) });
});

it("requires one workflow for job assumptions and agreement with the event payload", async () => {
  await using repo = await repository({ "ci.yml": `on: pull_request\njobs:\n${job("build")}` });
  const unscoped = await Effect.runPromise(
    Effect.flip(
      planWorkflows({
        root: repo.root,
        event: "push",
        ref: "main",
        assume: ["needs.build.result=success"],
      }),
    ),
  );
  expect(unscoped).toMatchObject({ reason: "assume-requires-workflow" });
  const eventPath = `${repo.root}/event.json`;
  await Bun.write(eventPath, JSON.stringify({ pull_request: { draft: true, base: { ref: "main" } } }));
  const pr = (assume: readonly string[]) =>
    Effect.runPromise(
      Effect.result(planWorkflows({ root: repo.root, event: "pull_request", eventPath, assume })),
    );
  expect(await pr(["github.event.pull_request.draft=false"])).toMatchObject({
    failure: { reason: "assume-conflict", assumption: "github.event.pull_request.draft" },
  });
  expect(await pr(["github.event.pull_request.draft=true"])).toMatchObject({ _tag: "Success" });
});

it("keeps an assumed output named like a prototype key as an own output", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", `on: push\njobs:\n${job("pick", "    outputs:\n      __proto__: x\n")}`),
  );
  const assumptions = await Effect.runPromise(
    admitAssumptions(["needs.pick.outputs.__proto__=x"], { event: "push", workflow: true }),
  );
  const facts = await Effect.runPromise(assumeJobs(parsed, assumptions));
  const values = facts.get("pick")?.outputs?.values ?? {};
  expect(Object.getOwnPropertyDescriptor(values, "__proto__")?.value).toBe("x");
});
