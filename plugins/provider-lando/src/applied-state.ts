import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";

export {
  APPLIED_STATE_VERSION,
  appliedPlanPath,
  appliedPlansDir,
  appliedStateInspectError,
} from "@lando/container-runtime/applied-state";

const store = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
export const {
  listAppliedPlans,
  loadAppliedPlanStrict,
  inspectAppliedPlan,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} = store;
