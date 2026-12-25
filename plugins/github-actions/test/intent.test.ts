import { expect, it } from "bun:test";
import { Effect } from "effect";
import { parseWorkflowLanguage } from "../src/language/parse.ts";
import { planWorkflows } from "../src/operations.ts";
import { OMITTED, makeProjector, projectJobIntent } from "../src/plan-report.ts";
import type { PlanWorkflowsOptions, PlannedJob } from "../src/plan-schema.ts";
import { analyzeWorkflow } from "../src/planning/intent.ts";
import { repository } from "./fixtures.ts";

const plan = async (workflow: string, options: Partial<PlanWorkflowsOptions> = {}) => {
  await using repo = await repository({ "ci.yml": workflow });
  return await Effect.runPromise(planWorkflows({ root: repo.root, event: "push", ref: "main", ...options }));
};
const jobs = async (workflow: string, options: Partial<PlanWorkflowsOptions> = {}) => {
  const report = await plan(workflow, options);
  return new Map((report.workflows[0]?.jobs ?? []).map((job): [string, PlannedJob] => [job.id, job]));
};
const job = (id: string, extra = "", steps = "      - run: echo private-script\n") =>
  `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps}`;
const on = "on: push\njobs:\n";

it("classifies conditions without assuming how needed jobs end", async () => {
  const planned = await jobs(
    on +
      job("build") +
      job("never", "    if: false\n") +
      job("test", "    needs: build\n") +
      job("tagged", "    needs: build\n    if: github.ref == 'refs/heads/main'\n") +
      job("other", "    needs: build\n    if: github.ref == 'refs/heads/dev'\n") +
      job("cleanup", "    needs: build\n    if: always()\n") +
      job("rescue", "    needs: build\n    if: failure()\n") +
      job("deploy", "    if: vars.DEPLOY == 'yes'\n"),
  );
  const conditions = Object.fromEntries([...planned].map(([id, row]) => [id, row.condition]));
  expect(conditions).toMatchObject({
    build: { status: "always" },
    never: { status: "never", source: { line: 9 } },
    test: { status: "when-needs-succeed" },
    tagged: { status: "when-needs-succeed" },
    other: { status: "never" },
    cleanup: { status: "always" },
    rescue: { status: "runtime", depends: ["job-status"] },
    deploy: { status: "runtime", depends: ["vars"] },
  });
});

it("names every context a deferred field waits on", async () => {
  const planned = await jobs(
    on +
      job("build") +
      job(
        "gated",
        "    needs: build\n    if: ${{ always() && !cancelled() && needs.build.result == 'success' && vars.GO == 'y' }}\n",
      ) +
      job(
        "both",
        "    needs: build\n    runs-on: ${{ vars.RUNNER || needs.build.outputs.runner }}\n",
      ).replace("    runs-on: ubuntu-latest\n    needs", "    needs") +
      job(
        "fan",
        "    needs: build\n    name: ${{ needs.build.outputs.label }}\n    strategy:\n      matrix:\n        os: ${{ fromJSON(format('[{0}{1}]', vars.A, needs.build.outputs.b)) }}\n",
      ),
  );
  expect(planned.get("gated")?.condition).toMatchObject({
    status: "runtime",
    depends: ["vars", "needs"],
  });
  expect(planned.get("both")?.legs[0]?.runsOn).toEqual({
    status: "runtime",
    depends: ["vars", "needs"],
    references: ["vars.RUNNER", "needs.build.outputs.runner"],
  });
  expect(planned.get("fan")?.strategy).toEqual({
    status: "runtime",
    depends: ["vars", "needs"],
    references: ["vars.A", "needs.build.outputs.b"],
  });
  const named = await jobs(
    on + job("build") + job("label", "    needs: build\n    name: ${{ needs.build.outputs.label }}\n"),
  );
  expect(named.get("label")?.legs[0]?.name).toEqual({
    status: "runtime",
    depends: ["needs"],
    references: ["needs.build.outputs.label"],
  });
});

it("does not expand a job whose condition is false, even with an invalid matrix", async () => {
  const planned = await jobs(
    on + job("skip", "    if: false\n    strategy:\n      matrix:\n        x: []\n"),
  );
  expect(planned.get("skip")).toMatchObject({
    strategy: { status: "not-applicable" },
    legCount: 0,
    legs: [],
  });
});

it("expands a static matrix on a dependent job and names each leg the way GitHub does", async () => {
  const planned = await jobs(
    on +
      job("build") +
      job(
        "test",
        "    needs: build\n    strategy:\n      fail-fast: false\n      max-parallel: 2\n      matrix:\n        node: [20, 22]\n        os: [linux]\n",
      ) +
      job("named", "    name: Lint\n    strategy:\n      matrix:\n        node: [24]\n") +
      job(
        "templated",
        "    name: Check ${{ matrix.node }}\n    strategy:\n      matrix:\n        node: [24]\n",
      ),
  );
  const test = planned.get("test");
  expect(test?.condition.status).toBe("when-needs-succeed");
  expect(test?.strategy).toEqual({ status: "known", failFast: false, maxParallel: 2 });
  expect(test?.legs.map((leg) => [leg.name, leg.matrix])).toEqual([
    [
      { status: "known", value: "test (20, linux)" },
      { node: 20, os: "linux" },
    ],
    [
      { status: "known", value: "test (22, linux)" },
      { node: 22, os: "linux" },
    ],
  ]);
  expect(planned.get("named")?.legs[0]?.name).toEqual({ status: "known", value: "Lint (24)" });
  expect(planned.get("templated")?.legs[0]?.name).toEqual({ status: "known", value: "Check 24" });
});

it("reports a matrix that depends on runtime facts instead of guessing", async () => {
  const planned = await jobs(
    on +
      job("build") +
      job(
        "fan",
        "    needs: build\n    strategy:\n      matrix: ${{ fromJSON(needs.build.outputs.list) }}\n",
      ) +
      job("vars", "    strategy:\n      matrix:\n        os: ${{ fromJSON(vars.OSES) }}\n"),
  );
  expect(planned.get("fan")?.strategy).toEqual({
    status: "runtime",
    depends: ["needs"],
    references: ["needs.build.outputs.list"],
  });
  expect(planned.get("vars")?.strategy).toEqual({
    status: "runtime",
    depends: ["vars"],
    references: ["vars.OSES"],
  });
  const supplied = await jobs(
    on + job("vars", "    strategy:\n      matrix:\n        os: ${{ fromJSON(vars.OSES) }}\n"),
    {
      vars: ['OSES=["a","b"]'],
    },
  );
  expect(supplied.get("vars")?.legs.map((leg) => leg.matrix)).toEqual([{ os: "a" }, { os: "b" }]);
});

it("reads runs-on as a label, a label list, or a runner group, and keeps legs whose runner is dynamic", async () => {
  const planned = await jobs(
    `${on}  one:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n  many:\n    runs-on: [self-hosted, linux]\n    steps:\n      - run: echo\n  group:\n    runs-on:\n      group: large\n      labels: [x64]\n    steps:\n      - run: echo\n  dynamic:\n    runs-on: \${{ vars.RUNNER }}\n    strategy:\n      matrix:\n        n: [1, 2]\n    steps:\n      - run: echo\n`,
  );
  expect(planned.get("one")?.legs[0]?.runsOn).toEqual({ status: "known", labels: ["ubuntu-latest"] });
  expect(planned.get("many")?.legs[0]?.runsOn).toEqual({ status: "known", labels: ["self-hosted", "linux"] });
  expect(planned.get("group")?.legs[0]?.runsOn).toEqual({ status: "known", labels: ["x64"], group: "large" });
  expect(planned.get("dynamic")?.legs.map((leg) => leg.runsOn)).toEqual([
    { status: "runtime", depends: ["vars"], references: ["vars.RUNNER"] },
    { status: "runtime", depends: ["vars"], references: ["vars.RUNNER"] },
  ]);
});

it("knows only the github facts the event supplies", async () => {
  const workflow =
    on +
    job("ref", "    if: github.ref_name == 'main' && github.event_name == 'push'\n") +
    job("actor", "    if: github.actor == 'octocat'\n") +
    job("payload", "    if: github.event.head_commit.message == 'x'\n");
  const planned = await jobs(workflow);
  expect(planned.get("ref")?.condition.status).toBe("always");
  expect(planned.get("actor")?.condition).toMatchObject({ status: "runtime", depends: ["github"] });
  expect(planned.get("payload")?.condition).toMatchObject({ status: "runtime", depends: ["github"] });
});

it("reads head_ref and base_ref as empty outside pull requests", async () => {
  const workflow =
    on.replace("on: push", "on: [push, pull_request]") +
    job("push-only", "    if: github.head_ref == '' && github.base_ref == ''\n") +
    job("head", "    if: github.head_ref == ''\n");
  expect((await jobs(workflow)).get("push-only")?.condition.status).toBe("always");
  await using repo = await repository({ "ci.yml": workflow });
  const pr = await Effect.runPromise(
    planWorkflows({ root: repo.root, event: "pull_request", baseRef: "main" }),
  );
  expect(pr.workflows[0]?.jobs[0]?.condition.status).toBe("never");
  expect(pr.workflows[0]?.jobs[1]?.condition).toMatchObject({
    status: "runtime",
    references: ["github.head_ref"],
  });
});

it("lists step kinds and authored action references, never script bodies or step inputs", async () => {
  const report = await plan(
    on +
      job(
        "build",
        "",
        "      - uses: actions/checkout@v4\n        with:\n          token: PRIVATE_WITH\n      - uses: ./.github/actions/lint\n      - uses: docker://alpine:3\n      - run: echo private-script\n        env:\n          KEY: PRIVATE_ENV\n",
      ),
  );
  expect(report.workflows[0]?.jobs[0]?.steps.map(({ category, uses }) => ({ category, uses }))).toEqual([
    { category: "repository-action", uses: "actions/checkout@v4" },
    { category: "local-action", uses: "./.github/actions/lint" },
    { category: "container-action", uses: "docker://alpine:3" },
    { category: "script", uses: undefined },
  ]);
  const wire = JSON.stringify(report);
  for (const hidden of ["private-script", "PRIVATE_WITH", "PRIVATE_ENV"]) expect(wire).not.toContain(hidden);
});

it("reports unmodeled features without aborting the plan", async () => {
  const report = await plan(`concurrency: ci\n${on}${job("deploy", "    environment: production\n")}`);
  const workflow = report.workflows[0];
  expect(workflow?.analysis).toEqual({ status: "planned" });
  expect(workflow?.findings.map((finding) => [finding.feature, finding.scope])).toEqual([
    ["concurrency", "workflow"],
  ]);
  expect(workflow?.jobs[0]?.findings.map((finding) => [finding.feature, finding.source.line])).toEqual([
    ["environment", 6],
  ]);
  expect(workflow?.jobs[0]?.legCount).toBe(1);
});

it("keeps a matched workflow matched when its jobs cannot be analyzed", async () => {
  const values = Array.from({ length: 20 }, (_, index) => index).join(", ");
  const report = await plan(
    on + job("wide", `    strategy:\n      matrix:\n        a: [${values}]\n        b: [${values}]\n`),
  );
  const workflow = report.workflows[0];
  expect(workflow?.trigger?.status).toBe("matched");
  expect(workflow?.analysis).toEqual({
    status: "failed",
    diagnostics: [
      expect.objectContaining({ code: "matrix-limit", source: expect.objectContaining({ line: 6 }) }),
    ],
  });
  expect(workflow?.jobs).toEqual([]);
  expect(report.summary).toMatchObject({ matched: 1, failed: 1, jobs: 0 });
});

it("charges each matrix's pre-exclusion product against the workflow's shared budget", async () => {
  const values = Array.from({ length: 129 }, (_, index) => index).join(", ");
  const excluded = `    strategy:\n      matrix:\n        x: [${values}]\n        exclude:\n          - {}\n`;
  const report = await plan(on + job("first", excluded) + job("second", excluded));
  expect(report.workflows[0]?.analysis).toEqual({
    status: "failed",
    diagnostics: [expect.objectContaining({ code: "matrix-limit" })],
  });
});

it("redacts evaluated values and secret-shaped matrix entries before they reach the report", async () => {
  const report = await plan(
    on +
      job(
        "build",
        "    name: build ${{ matrix.conn }}\n    strategy:\n      matrix:\n        conn: ['password=hunter2-private']\n",
      ),
  );
  const wire = JSON.stringify(report);
  expect(wire).not.toContain("hunter2-private");
  expect(wire).toContain("[redacted]");
});

it("leaves out values that exceed the per-value bound and marks the report truncated", async () => {
  const long = "x".repeat(600);
  const report = await plan(
    on + job("build", `    strategy:\n      matrix:\n        blob: ['${long}']\n        os: [linux]\n`),
  );
  const leg = report.workflows[0]?.jobs[0]?.legs[0];
  expect(leg?.matrix).toEqual({ os: "linux" });
  expect(leg?.omitted).toEqual(["blob"]);
  expect(leg?.name).toEqual({ status: "known", value: OMITTED });
  expect(JSON.stringify(report)).not.toContain(long);
  expect(report.truncated).toBe(true);
});

it("omits a value when bounded redaction fails, without an unbounded fallback", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", on + job("build", "    strategy:\n      matrix:\n        os: [linux]\n")),
  );
  const [intent] = await Effect.runPromise(analyzeWorkflow(parsed, {}));
  if (intent === undefined) throw new Error("expected one job");
  const projector = Effect.runSync(makeProjector({ redactStringBounded: () => undefined }));
  const row = await Effect.runPromise(projectJobIntent(projector, "ci.yml", intent, []));
  expect(row.legs[0]).toMatchObject({ matrix: {}, omitted: [OMITTED], runsOn: { labels: [OMITTED] } });
  expect(projector.budget.truncated).toBe(true);
});

it("stops adding legs when the aggregate report budget runs out", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      on + job("build", "    strategy:\n      matrix:\n        n: [1, 2, 3]\n"),
    ),
  );
  const [intent] = await Effect.runPromise(analyzeWorkflow(parsed, {}));
  if (intent === undefined) throw new Error("expected one job");
  const projector = Effect.runSync(makeProjector());
  projector.budget.remaining = 1;
  const row = await Effect.runPromise(projectJobIntent(projector, "ci.yml", intent, []));
  expect(row.legCount).toBe(3);
  expect(row.legs.length).toBeLessThan(3);
  expect(projector.budget.truncated).toBe(true);
});
