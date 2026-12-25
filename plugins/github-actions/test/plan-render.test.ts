import { expect, it } from "bun:test";
import { Effect } from "effect";
import { planWorkflows } from "../src/operations.ts";
import { renderPlan } from "../src/plan-render.ts";
import type { PlanWorkflowsOptions } from "../src/plan-schema.ts";
import { repository } from "./fixtures.ts";

const steps = "    runs-on: ubuntu-latest\n    steps:\n      - run: echo private-script\n";
const files = {
  "ci.yml": `on: push\njobs:\n  build:\n${steps}`,
  "nightly.yml": `on:\n  schedule:\n    - cron: '0 6 * * *'\n    - cron: '0 18 * * 1'\njobs:\n  sweep:\n${steps}`,
  "pr.yml": `on: pull_request\njobs:\n  check:\n${steps}`,
  "release.yml": `on: release\njobs:\n  publish:\n${steps}`,
};
const plan = async (options: Omit<PlanWorkflowsOptions, "root">) => {
  await using repo = await repository(files);
  return await Effect.runPromise(planWorkflows({ root: repo.root, ...options }));
};

it("collapses workflows that do not declare the event into one line and keeps every other reason", async () => {
  const report = await plan({ event: "push", ref: "main" });
  expect(report.workflows.map((workflow) => workflow.trigger?.reason)).toEqual([
    "event-matched",
    "event-not-declared",
    "event-not-declared",
    "event-not-declared",
  ]);
  const output = renderPlan(report);
  expect(output).toContain("3 workflows do not declare push: nightly.yml, pr.yml, release.yml");
  expect(output).not.toContain(".github/workflows/pr.yml");
  expect(output).toContain(".github/workflows/ci.yml  matched");
});

it("lists the declared crons when no schedule is named, without inventing a target", async () => {
  const output = renderPlan(await plan({ event: "schedule" }));
  expect(output.split("\n")[0]).toBe("GitHub Actions plan (offline): simulated schedule");
  expect(output).toContain("declares '0 6 * * *', '0 18 * * 1'; pass --schedule '<cron>'");
  const named = await plan({ event: "schedule", schedule: "0 12 * * *" });
  expect(renderPlan(named).split("\n")[0]).toBe(
    "GitHub Actions plan (offline): simulated schedule for '0 12 * * *'",
  );
});
