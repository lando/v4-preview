import { expect, it } from "bun:test";
import { Effect } from "effect";
import type { VerifiedActionSource } from "../src/actions/source/index.ts";
import { type ParsedWorkflowLanguage, parseWorkflowLanguage } from "../src/language/parse.ts";
import {
  type FeatureId,
  type FeatureScope,
  detectFeatures,
  featureRegistry,
} from "../src/planning/registry.ts";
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
      actionKind: () => (row.metadata === undefined ? undefined : "composite"),
    });
    expect(findings.filter((finding) => finding.feature === feature)).toEqual([
      expect.objectContaining({ scope: row.scope, source: expect.objectContaining({ line: row.line }) }),
    ]);
    const refusal = await Effect.runPromise(
      Effect.flip(scheduleWorkflow(parsed, { actionSources: sources })),
    );
    expect(refusal).toMatchObject({ code: entry.refusal });
  },
);

it("reports nothing for a workflow that uses no unmodeled feature", async () => {
  const parsed = await Effect.runPromise(
    parseWorkflowLanguage("ci.yml", `permissions:\n  id-token: none\n  contents: read\n${job("")}`),
  );
  expect(detectFeatures({ parsed })).toEqual([]);
});
