import type { AppPlanBase, LandoCommandWarning } from "@lando/sdk/schema";
import { buildAppKind } from "../services/build-app-kind.ts";

/**
 * Scratch and global apps never reconcile their own dotenv files: neither starts
 * from a project directory whose file Lando may own. The declaration stays on the
 * plan and each start says so instead of silently dropping it.
 */
type DotenvWarning = Extract<LandoCommandWarning, { code: "LANDO_DOTENV_NOT_WRITTEN" }>;

export const selectDotenvWarnings = (plan: AppPlanBase): readonly DotenvWarning[] => {
  if (buildAppKind(plan) === "user") return [];
  return Object.values(plan.services).flatMap((service) => {
    const dotenv = service.dotenv;
    if (dotenv === undefined) return [];
    return [
      {
        code: "LANDO_DOTENV_NOT_WRITTEN",
        message: `Service ${service.name} declares dotenv file ${dotenv.file}, but Lando writes service dotenv files only for user apps.`,
        remediation: `Set these values under services.${service.name}.environment for this app.`,
        context: { service: service.name, file: dotenv.file },
      },
    ];
  });
};
