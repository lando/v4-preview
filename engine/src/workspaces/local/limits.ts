import type { AppPlanBase } from "@lando/sdk/schema";
import { plannedLimits } from "../../planner/workspace-limits.ts";
import type { LimitEvidence } from "../capabilities.ts";

export const limitEvidence = (
  plan: Pick<AppPlanBase, "extensions" | "provider">,
): LimitEvidence | undefined => {
  const planned = plannedLimits(plan);
  return planned && { ...planned, provider: String(plan.provider) };
};
