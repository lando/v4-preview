import { Context } from "effect";

import type { AppPlanBase, AppliedAppPlan } from "../schema/index.ts";

export class AppPlanSanitizer extends Context.Service<
  AppPlanSanitizer,
  {
    /** The applied record a provider persists for `plan`: never carries invocation-time steps. */
    readonly sanitizeForPersistence: (plan: AppPlanBase) => AppliedAppPlan;
  }
>()("@lando/core/AppPlanSanitizer") {}

export type AppPlanSanitizerShape = AppPlanSanitizer["Service"];
