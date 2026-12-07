import type { JobIntent, LegIntent, StrategyIntent } from "./intent.ts";
import type { Decision } from "./job-fields.ts";

// A decision reads an assumption exactly when the same analysis without the assumptions
// cannot make it: evaluation is deterministic, and without them every assumed path is unknown.
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const decided = (decision: Decision<unknown>): unknown =>
  decision.kind === "known" ? decision.value : undefined;
const legDecisions = (leg: LegIntent) => ({
  matrix: leg.matrix,
  name: decided(leg.name),
  runner: decided(leg.runner),
  timeoutMinutes: decided(leg.timeoutMinutes),
  continueOnError: decided(leg.continueOnError),
});
const strategyDecision = (strategy: StrategyIntent) =>
  strategy.status === "known"
    ? { failFast: strategy.failFast, maxParallel: strategy.maxParallel, legs: strategy.legs.length }
    : strategy.status;

const markJob = (job: JobIntent, baseline: JobIntent | undefined): JobIntent => {
  const { condition, strategy } = job;
  const marked: JobIntent = {
    ...job,
    condition:
      condition.status !== "runtime" && condition.status !== baseline?.condition.status
        ? { status: condition.status, assumed: true }
        : condition,
  };
  if (strategy.status !== "known") return marked;
  const before = baseline?.strategy;
  const comparable =
    before?.status === "known" && same(strategyDecision(before), strategyDecision(strategy))
      ? before
      : undefined;
  const legs = strategy.legs.map((leg, index) => {
    const prior = comparable?.legs[index];
    return prior !== undefined && same(legDecisions(prior), legDecisions(leg))
      ? leg
      : { ...leg, assumed: true as const };
  });
  return {
    ...marked,
    strategy: { ...strategy, legs, ...(comparable === undefined ? { assumed: true } : {}) },
  };
};

/**
 * Mark every decision the assumptions made: one the baseline (the same analysis without
 * them) left undecided or decided differently. A missing baseline marks every decision.
 */
export const markAssumed = (
  hypothetical: readonly JobIntent[],
  baseline: readonly JobIntent[],
): readonly JobIntent[] =>
  hypothetical.map((job) =>
    markJob(
      job,
      baseline.find((candidate) => candidate.job.id.value === job.job.id.value),
    ),
  );
