import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Schema from "effect/Schema";

const workflowsDir = resolve(import.meta.dirname, "../../../.github/workflows");

const decodeWorkflow = Schema.decodeUnknownSync(
  Schema.Struct({
    on: Schema.Struct({ pull_request: Schema.Struct({ types: Schema.Array(Schema.String) }) }),
    jobs: Schema.Record(
      Schema.String,
      Schema.Struct({
        if: Schema.optionalKey(Schema.String),
        needs: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      }),
    ),
  }),
);

test.each([
  ["ci", "ci.yml", ["selection", "ci"]],
  ["provider-matrix", "provider-matrix.yml", ["container-helper"]],
] as const)("%s does no work on drafts and admits ready PRs", async (_name, file, entryJobs) => {
  const workflow = decodeWorkflow(Bun.YAML.parse(await Bun.file(resolve(workflowsDir, file)).text()));
  expect([...workflow.on.pull_request.types]).toEqual([
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
  ]);

  const selectedJobs = (event: string, draft: boolean, cancelled = false): readonly string[] => {
    const results = new Map<string, boolean>();
    const runs = (id: string): boolean => {
      const known = results.get(id);
      if (known !== undefined) return known;
      const job = workflow.jobs[id];
      if (job === undefined) throw new Error(`Unknown prerequisite: ${id}`);
      const deps = typeof job.needs === "string" ? [job.needs] : (job.needs ?? []);
      const needs = Object.fromEntries(
        deps.map((dep) => [
          dep,
          { result: runs(dep) ? "success" : "skipped", outputs: { broad: "true", profile: "runtime" } },
        ]),
      );
      const condition = job.if?.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
      const statusCheck = /\b(?:always|cancelled|success|failure)\(/u.test(condition ?? "");
      const evaluate = new Function(
        "github",
        "needs",
        "vars",
        "always",
        "cancelled",
        "failure",
        `return ${condition ?? "true"}`,
      );
      const github = { event_name: event, event: { pull_request: { draft } }, ref: "refs/heads/main" };
      const selected =
        (statusCheck || deps.every(runs)) &&
        evaluate(
          github,
          needs,
          {},
          () => true,
          () => cancelled,
          () => false,
        ) === true;
      results.set(id, selected);
      return selected;
    };
    return Object.keys(workflow.jobs).filter(runs);
  };
  expect(selectedJobs("pull_request", true)).toEqual([]);
  expect(selectedJobs("pull_request", false)).toEqual(expect.arrayContaining([...entryJobs]));
  for (const event of ["merge_group", "push", "schedule", "workflow_dispatch"]) {
    expect(selectedJobs(event, false)).toEqual(expect.arrayContaining([...entryJobs]));
  }
  if (workflow.jobs.ci !== undefined) expect(selectedJobs("pull_request", false, true)).not.toContain("ci");
});
