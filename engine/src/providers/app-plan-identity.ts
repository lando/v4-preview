import { type AppPlanBase, type AppRef, isScratchApp } from "@lando/sdk/schema";

/** Root matching is separate: scratch identities can share a user app's root. */
export const matchesAppPlanIdentity = (plan: AppPlanBase, app: Pick<AppRef, "kind" | "id">): boolean =>
  app.kind === "scratch" ? plan.id === app.id && isScratchApp(plan) : !isScratchApp(plan);
