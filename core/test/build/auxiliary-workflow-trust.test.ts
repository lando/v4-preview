import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Schema from "effect/Schema";

const workflowSchema = Schema.Struct({
  on: Schema.Record(Schema.String, Schema.Unknown),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      "runs-on": Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      if: Schema.optional(Schema.String),
    }),
  ),
});

test.each(["drupal-journey", "rails-journey", "platform-readiness", "workflow-performance"])(
  "%s enforces its schedule and manual dispatch policy",
  async (name) => {
    const source = await Bun.file(
      resolve(import.meta.dirname, `../../../.github/workflows/${name}.yml`),
    ).text();
    const workflow = Schema.decodeUnknownSync(workflowSchema)(Bun.YAML.parse(source));
    expect(Object.keys(workflow.on)).not.toContain("pull_request");
    expect(Object.keys(workflow.on)).toContain("workflow_dispatch");
    const readiness = name === "platform-readiness";
    const evidenceJobs = Object.entries(workflow.jobs).filter(([id, job]) =>
      readiness ? id.startsWith("platform-readiness-") : job["runs-on"].includes("self-hosted"),
    );
    if (name !== "workflow-performance") expect(evidenceJobs).toHaveLength(readiness ? 6 : 4);
    for (const [id, job] of evidenceJobs) {
      expect(job.if).toBeDefined();
      const evaluate = new Function("github", `return ${job.if}`);
      for (const [event_name, ref, ref_type, allowed] of [
        ["pull_request", "refs/heads/main", "branch", false],
        ["workflow_dispatch", "refs/heads/topic", "branch", readiness],
        ["workflow_dispatch", "refs/tags/v4", "tag", false],
        ["schedule", "refs/heads/topic", "branch", false],
        ["push", "refs/heads/main", "branch", false],
        ["workflow_dispatch", "refs/heads/main", "branch", true],
        ["schedule", "refs/heads/main", "branch", true],
      ] as const) {
        const actual: unknown = evaluate({ event_name, ref, ref_type });
        expect({ id, event_name, ref, allowed: actual }).toEqual({ id, event_name, ref, allowed });
      }
    }
  },
);
