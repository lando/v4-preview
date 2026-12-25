import { type ServicePlan, effectiveReadiness } from "@lando/sdk/schema";

/**
 * The readiness supervisor's per-service wait: the service's own probe schedule plus a three
 * second margin, never under the two minute floor. The service-readiness watch takes the maximum
 * across its targets, and the database credential clock bounds a cold server by the same figure,
 * so neither site can drift from the other.
 */
export const readinessSupervisorBudgetMs = (
  service: Pick<ServicePlan, "readiness" | "healthcheck">,
): number => {
  const check = effectiveReadiness(service);
  if (check === undefined) return 120_000;
  const schedule =
    (check.startPeriodSeconds ?? 0) +
    Math.max(1, check.retries) * (check.timeoutSeconds + check.intervalSeconds) +
    3;
  return Math.max(120_000, schedule * 1_000);
};
