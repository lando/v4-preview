import { expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import type { VerifiedActionSource } from "../src/actions/source/index.ts";
import { type ParsedWorkflowLanguage, parseWorkflowLanguage } from "../src/language/parse.ts";
import { projectFinding } from "../src/plan-report.ts";
import { FeatureFinding } from "../src/plan-schema.ts";
import { type FeatureId, actionRegistry } from "../src/planning/compatibility.ts";
import { analyzeWorkflow } from "../src/planning/intent.ts";
import { type FeatureScope, detectFeatures, featureRegistry, jobRegistry } from "../src/planning/registry.ts";
import { advanceSchedule, scheduleWorkflow } from "../src/planning/schedule.ts";
import { verifiedFixture } from "./action-fixture.ts";

const job = (extra: string, step = "      - run: echo build") =>
  `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${step}\n`;
const composite =
  "name: fixture\ndescription: fixture\nruns:\n  using: composite\n  steps:\n    - run: echo inner\n      shell: bash\n";
interface Row {
  readonly workflow: (uses: string) => string;
  readonly scope: FeatureScope;
  readonly line: number;
  readonly metadata?: string;
  readonly mutate?: (parsed: ParsedWorkflowLanguage) => void;
}
// Typed by FeatureId: a registry entry without a row here fails typecheck.
const rows: Record<FeatureId, Row> = {
  concurrency: { workflow: () => `concurrency: ci\n${job("")}`, scope: "workflow", line: 1 },
  environment: { workflow: () => job("    environment: production\n"), scope: "job", line: 5 },
  snapshot: { workflow: () => job("    snapshot: custom-image\n"), scope: "job", line: 5 },
  "oidc-token": { workflow: () => `permissions:\n  id-token: write\n${job("")}`, scope: "workflow", line: 2 },
  "reusable-workflow": {
    workflow: () => "on: push\njobs:\n  call:\n    uses: owner/repo/.github/workflows/build.yml@main\n",
    scope: "job",
    line: 4,
  },
  "composite-action": {
    workflow: (uses) => job("", `      - uses: ${uses}`),
    scope: "step",
    line: 6,
    metadata: composite,
  },
  "step-kind": {
    workflow: () => job(""),
    scope: "step",
    line: 3,
    mutate: (parsed) => {
      const build = parsed.workflow.jobs[0];
      if (build?.type !== "job") throw new Error("expected an ordinary job");
      build.steps.push({ id: "wait", wait: [] });
    },
  },
};

it("covers every registry entry with a behavioral row", () => {
  expect(Object.keys(rows).sort()).toEqual(featureRegistry.map((entry) => entry.feature).sort());
});

it.each(featureRegistry.map((entry) => [entry.feature, entry] as const))(
  "%s is reported by planning and refused by the scheduler from the same entry",
  async (feature, entry) => {
    const row = rows[feature];
    const fixture = await verifiedFixture(row.metadata);
    const parsed = await Effect.runPromise(parseWorkflowLanguage("ci.yml", row.workflow(fixture.uses)));
    row.mutate?.(parsed);
    const sources: VerifiedActionSource[] = row.metadata === undefined ? [] : [fixture.verified];
    const findings = detectFeatures({
      parsed,
      actionFeature: () => (row.metadata === undefined ? undefined : actionRegistry.composite.feature),
    });
    expect(findings).toHaveLength(1);
    const [finding] = findings;
    if (!finding) throw new Error("expected a feature finding");
    expect(finding).toMatchObject({ feature, scope: row.scope, source: { line: row.line } });
    const report = Schema.decodeUnknownSync(FeatureFinding)(projectFinding(finding), {
      onExcessProperty: "error",
    });
    expect(report).toMatchObject({ feature, assessment: "unsupported", remediation: entry.remediation });
    const refusal = await Effect.runPromise(
      Effect.flip(scheduleWorkflow(parsed, { actionSources: sources })),
    );
    expect(refusal).toMatchObject({
      code: entry.refusal,
      remediation: report.remediation,
      source: finding.source,
    });
  },
);

it("reports nothing for a workflow that uses no unmodeled feature", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", `permissions:\n  id-token: none\n  contents: read\n${job("")}`),
  );
  expect(detectFeatures({ parsed })).toEqual([]);
});

const reusePath = ".github/workflows/reuse.yml";
const reuseBody = job("").replace("on: push", "on: workflow_call");
const manifest = (runs: string) => `name: fixture\ndescription: fixture\nruns:\n  using: ${runs}\n`;

type ActionCase = { metadata?: string; subpath?: string; refusal?: string };
const actionCases: Record<keyof typeof actionRegistry, ActionCase> = {
  script: {},
  "metadata-deferred": {},
  node20: { metadata: manifest("node20\n  main: main.js") },
  node24: { metadata: manifest("node24\n  main: main.js") },
  docker: { metadata: manifest("docker\n  image: Dockerfile") },
  composite: { metadata: composite, refusal: "unsupported-composite-expansion" },
  "reusable-workflow": { metadata: reuseBody, subpath: reusePath, refusal: "unsupported-reusable-workflow" },
};

it.each(Object.entries(actionCases))("schedules %s only within its offline limits", async (kind, row) => {
  const fixture = await verifiedFixture(row.metadata, row.subpath);
  const workflow = kind === "script" ? job("") : job("", `      - uses: ${fixture.uses}`);
  const parsed = await Effect.runPromise(parseWorkflowLanguage("ci.yml", workflow));
  const schedule = scheduleWorkflow(parsed, {
    actionSources: row.metadata === undefined ? [] : [fixture.verified],
  });
  if (row.refusal) {
    const refusal = await Effect.runPromise(Effect.flip(schedule));
    expect(refusal).toMatchObject({
      _tag: "PlanningError",
      code: row.refusal,
      source: { file: "ci.yml", line: 6 },
    });
  } else {
    const { actions } = await Effect.runPromise(schedule);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      jobId: "build",
      stepIndex: 0,
      kind,
      lifecycle: "external-facts-required",
    });
  }
});

it("reports the job call site even when verified reusable workflow metadata is supplied", async () => {
  const fixture = await verifiedFixture(reuseBody, reusePath);
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", `on: push\njobs:\n  call:\n    uses: ${fixture.uses}\n`),
  );
  const refusal = await Effect.runPromise(
    Effect.flip(scheduleWorkflow(parsed, { actionSources: [fixture.verified] })),
  );
  expect(refusal).toMatchObject({
    _tag: "PlanningError",
    code: "unsupported-reusable-workflow",
    source: { file: "ci.yml", line: 4 },
  });
});

it("refuses an unknown action runtime before creating a schedule", async () => {
  const fixture = await verifiedFixture(manifest("node16\n  main: main.js"));
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", job("", `      - uses: ${fixture.uses}`)),
  );
  const failure = await Effect.runPromise(
    Effect.flip(scheduleWorkflow(parsed, { actionSources: [fixture.verified] })),
  );
  expect(failure).toMatchObject({ reason: "metadata-invalid" });
});

it("checks every registered job field against static intent and private readiness", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      `on: push
jobs:
  publish:
    needs: build
    if: needs.build.outputs.ready == 'yes'
    runs-on: ubuntu-latest
    steps:
      - run: publish
  build:
    name: Compile
    runs-on: ubuntu-latest
    outputs:
      ready: external
    timeout-minutes: 10
    continue-on-error: true
    strategy:
      fail-fast: false
      max-parallel: 5
      matrix:
        node: [1, 2, 3, 4, 5]
    steps:
      - run: build
`,
    ),
  );
  const intent = await Effect.runPromise(analyzeWorkflow(parsed, {}));
  const schedule = await Effect.runPromise(scheduleWorkflow(parsed));
  const strategy = intent[0]?.strategy;
  if (strategy?.status !== "known") throw new Error("expected a static matrix");
  const leg = strategy.legs[0];
  const first = schedule.legs[0];
  const evidence = {
    "jobs.needs": () => {
      expect(intent.map(({ job }) => job.id.value)).toEqual(["build", "publish"]);
      expect(schedule.jobs[1]?.needs).toEqual(["build"]);
    },
    "jobs.if": () => {
      expect(intent[1]?.condition.status).toBe("runtime");
      expect(schedule.jobs[1]?.state).toBe("deferred");
    },
    "jobs.outputs": () => {
      expect(schedule.jobs[0]?.outputNames).toEqual(["ready"]);
      expect(schedule.jobs[0]?.outputResolution).toBe("external-job-facts-required");
    },
    "jobs.name": () => expect(leg?.name).toEqual({ kind: "known", value: "Compile (1)" }),
    "jobs.runs-on": () =>
      expect(leg?.runner).toEqual({ kind: "known", value: { labels: ["ubuntu-latest"] } }),
    "strategy.matrix": () => {
      expect(strategy.legs.map((l) => l.matrix.node)).toEqual([1, 2, 3, 4, 5]);
      expect(schedule.legs.map((l) => l.matrix.node)).toEqual([1, 2, 3, 4, 5]);
    },
    "strategy.max-parallel": () => {
      expect(strategy.maxParallel).toBe(5);
      expect(schedule.legs.filter((l) => l.state === "ready")).toHaveLength(4);
    },
    "strategy.fail-fast": () => {
      expect(strategy.failFast).toBe(false);
      expect(first?.failFast).toBe(false);
    },
    "jobs.continue-on-error": () => {
      expect(leg?.continueOnError).toEqual({ kind: "known", value: true });
      expect(first?.continueOnError).toBe(true);
    },
    "jobs.timeout-minutes": () => {
      expect(leg?.timeoutMinutes).toEqual({ kind: "known", value: 10 });
      expect(first?.timeoutMs).toBe(600000);
    },
  };
  const fields = Object.values(jobRegistry).flatMap((row) => [...row.fields]);
  expect(Object.keys(evidence).sort()).toEqual(fields.sort());
  for (const field of fields) evidence[field]();
});

it("refuses a matrix over the shared budget before exclusions in both consumers", async () => {
  const values = Array.from({ length: 17 }, (_, i) => i).join(", ");
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      job(`    strategy:
      matrix:
        a: [${values}]
        b: [${values}]
        exclude:
          - {}
`),
    ),
  );
  const intent = await Effect.runPromise(Effect.flip(analyzeWorkflow(parsed, {})));
  const schedule = await Effect.runPromise(Effect.flip(scheduleWorkflow(parsed)));
  expect(intent).toMatchObject({ code: "matrix-limit", source: { file: "ci.yml", line: 6 } });
  expect(schedule).toMatchObject({ code: "matrix-limit", source: intent.source });
});

it("honors an authored parallel cap below the local slot limit", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage(
      "ci.yml",
      job(`    strategy:
      max-parallel: 2
      matrix:
        x: [1, 2, 3]
`),
    ),
  );
  const schedule = await Effect.runPromise(scheduleWorkflow(parsed));
  expect(schedule.legs.map((leg) => leg.state)).toEqual(["ready", "ready", "queued"]);
});

it("bounds output values both at completion and when supplied later", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", job("    outputs:\n      name: external\n")),
  );
  const initial = await Effect.runPromise(scheduleWorkflow(parsed));
  const legId = initial.legs[0]?.id;
  if (!legId) throw new Error("expected a ready leg");
  const completion = { legId, outcome: "success" as const };
  const missing = await Effect.runPromise(advanceSchedule(initial, { completions: [completion] }));
  const complete = (name: string) =>
    advanceSchedule(initial, { completions: [{ ...completion, outputs: { name } }] });
  const resolve = (name: string) =>
    advanceSchedule(missing, { resolvedOutputs: [{ legId, outputs: { name } }] });
  const value = "x".repeat(16384);
  expect((await Effect.runPromise(complete(value))).legs[0]?.outputs?.name).toBe(value);
  expect((await Effect.runPromise(resolve(value))).legs[0]?.outputs?.name).toBe(value);
  expect(await Effect.runPromise(Effect.flip(complete(`${value}x`)))).toMatchObject({
    code: "completion-limit",
  });
  expect(await Effect.runPromise(Effect.flip(resolve(`${value}x`)))).toMatchObject({
    code: "outputs-invalid",
  });
});
