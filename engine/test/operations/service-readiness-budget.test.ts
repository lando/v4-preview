import { expect, test } from "bun:test";
import type { HealthcheckPlan } from "@lando/sdk/schema";
import { readinessSupervisorBudgetMs } from "../../src/operations/service-readiness-budget.ts";

const probe = (overrides: Partial<HealthcheckPlan>): HealthcheckPlan => ({
  kind: "command",
  command: ["true"],
  intervalSeconds: 1,
  timeoutSeconds: 1,
  retries: 1,
  ...overrides,
});

test.each([
  // startPeriod + max(1, retries) * (timeout + interval) + 3, in seconds.
  [
    "the probe schedule outlasts the floor",
    probe({ startPeriodSeconds: 30, retries: 40, timeoutSeconds: 5, intervalSeconds: 5 }),
    433_000,
  ],
  [
    "few retries stay under the floor",
    probe({ startPeriodSeconds: 2, retries: 5, timeoutSeconds: 3 }),
    120_000,
  ],
  [
    "no retries still count as one attempt",
    probe({ startPeriodSeconds: 0, retries: 0, timeoutSeconds: 120, intervalSeconds: 10 }),
    133_000,
  ],
] as const)("a readiness probe where %s budgets %s ms", (_case, plan, expected) => {
  expect(readinessSupervisorBudgetMs({ readiness: plan })).toBe(expected);
});

test("falls back to native health and floors a service with no probe", () => {
  expect(
    readinessSupervisorBudgetMs({
      healthcheck: probe({ startPeriodSeconds: 200, retries: 1, timeoutSeconds: 1, intervalSeconds: 1 }),
    }),
  ).toBe(205_000);
  expect(readinessSupervisorBudgetMs({})).toBe(120_000);
});
