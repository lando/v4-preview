import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Schema from "effect/Schema";
import { renderCiTimingReportWorkflow } from "../../../scripts/build-ci-timing-report-workflow.ts";

const Permissions = Schema.Record(Schema.String, Schema.String);
const Workflow = Schema.Struct({
  on: Schema.Record(Schema.String, Schema.Unknown),
  permissions: Permissions,
  concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.Boolean }),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      if: Schema.optionalKey(Schema.String),
      permissions: Permissions,
      steps: Schema.Array(
        Schema.Struct({
          with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        }),
      ),
    }),
  ),
});

test("publishes the generated workflow with serialized, default-branch-only issue writes", async () => {
  const committed = await Bun.file(
    resolve(import.meta.dirname, "../../../.github/workflows/ci-timing-report.yml"),
  ).text();
  const generated = renderCiTimingReportWorkflow();
  const workflow = Schema.decodeUnknownSync(Workflow)(Bun.YAML.parse(generated));
  expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  expect(workflow.on.schedule).toEqual([{ cron: "41 5 * * *" }]);
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency).toEqual({ group: "ci-timing-report", "cancel-in-progress": false });
  const writers = Object.entries(workflow.jobs).filter(([, job]) => job.permissions.issues === "write");
  expect(writers.map(([name]) => name)).toEqual(["report"]);
  const report = workflow.jobs.report;
  expect(report?.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
  expect(report?.if).toBe(
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')",
  );
  expect(report?.steps[0]?.with?.["persist-credentials"]).toBe(false);
  expect(report?.steps.filter((step) => step.env?.GH_TOKEN).map((step) => step.env?.GH_TOKEN)).toEqual([
    "${{ github.token }}",
  ]);
  expect(committed).toBe(generated);
});
