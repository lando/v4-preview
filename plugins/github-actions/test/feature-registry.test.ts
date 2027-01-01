import { expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import type { VerifiedActionSource } from "../src/actions/source/index.ts";
import { type ParsedWorkflowLanguage, parseWorkflowLanguage } from "../src/language/parse.ts";
import { projectFinding } from "../src/plan-report.ts";
import { FeatureFinding } from "../src/plan-schema.ts";
import { type FeatureId, actionRegistry } from "../src/planning/compatibility.ts";
import { type FeatureScope, detectFeatures, featureRegistry } from "../src/planning/registry.ts";
import { scheduleWorkflow } from "../src/planning/schedule.ts";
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
