import type { AppPlanBase, LandoCommandWarning } from "@lando/sdk/schema";
import { BUILD_PREPARE_NOT_RUN_EXTENSION_KEY } from "../planner/build-prepare.ts";
import { buildAppKind } from "../services/build-app-kind.ts";

type BuildPrepareWarning = Extract<LandoCommandWarning, { code: "LANDO_BUILD_PREPARE_NOT_RUN" }>;

/**
 * Scratch and global apps get no prepare job, so each start names the services whose
 * `build.prepare` steps it does not run instead of dropping them silently. A scratch
 * fork reads the user app's Landofile, so its advice keeps the steps where they are.
 */
export const selectBuildPrepareWarnings = (plan: AppPlanBase): readonly BuildPrepareWarning[] => {
  const scratch = buildAppKind(plan) === "scratch";
  return Object.values(plan.services).flatMap((service) =>
    service.extensions[BUILD_PREPARE_NOT_RUN_EXTENSION_KEY] === true
      ? [
          {
            code: "LANDO_BUILD_PREPARE_NOT_RUN",
            message: `Service ${service.name} declares build.prepare steps, but Lando runs them only for user apps.`,
            remediation: scratch
              ? `Keep the steps in services.${service.name}.build.prepare: they run when you start the user app with \`lando start\`. This scratch app runs the service's other build steps only.`
              : `Move the steps to services.${service.name}.build.app for this app.`,
            context: { service: service.name },
          },
        ]
      : [],
  );
};
