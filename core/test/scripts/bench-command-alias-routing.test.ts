import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { readBaseline } from "../../../scripts/bench-command-alias-routing.ts";

const trackedBaseline = resolve(import.meta.dirname, "../../../scripts/bench-baselines.json");

test("the tracked baselines budget every command alias routing case, so the perf gate can run", async () => {
  // readBaseline refuses a baseline that leaves any case without a positive budget.
  await expect(readBaseline(trackedBaseline)).resolves.toMatchObject({ allowedRegressionPercent: 25 });
});
