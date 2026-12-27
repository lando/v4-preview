import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { CASES, percentile95, readBaseline } from "../../../scripts/bench-command-alias-routing.ts";

const trackedBaseline = resolve(import.meta.dirname, "../../../scripts/bench-baselines.json");

test("the tracked baselines budget every command alias routing case, so the perf gate can run", async () => {
  // readBaseline refuses a baseline that leaves any case without a positive budget.
  await expect(readBaseline(trackedBaseline)).resolves.toMatchObject({ allowedRegressionPercent: 25 });
});

test("only completion cases have 100 warm runs, with a 100 ms budget", async () => {
  const { cases, warmRuns, allowedRegressionPercent } = await readBaseline(trackedBaseline);
  expect(warmRuns).toBe(15);
  for (const { id, ran } of CASES) {
    const completion = "offers" in ran;
    const entry = cases[id];
    expect(entry?.warmRuns).toBe(completion ? 100 : undefined);
    if (completion) {
      const budget = (entry?.baselineWarmP95Ms ?? Number.NaN) * (1 + allowedRegressionPercent / 100);
      expect(budget).toBe(100);
    }
  }
});

test("completion p95 tolerates five slow samples and detects six", () => {
  const samples = (slowCount: number) => [
    ...Array<number>(slowCount).fill(125),
    ...Array<number>(100 - slowCount).fill(25),
  ];
  expect(percentile95(samples(5))).toBe(25);
  expect(percentile95(samples(6))).toBe(125);
});
