import type { AppPlan, CurrentExecutableAppPlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";

export const currentTestPlan = (plan: AppPlan): CurrentExecutableAppPlan => {
  return makeExecutableAppPlanFixture({ ...plan, primaryService: plan.primaryService });
};
