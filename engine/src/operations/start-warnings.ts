import { checkLocalOverrideGit } from "@lando/landofile/lint";
import type { AppPlanBase, LandoCommandWarning } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import { unlistedWorktreeWarnings } from "../planner/git-host-checks.ts";
import { wildcardRouteTieWarnings } from "../planner/wildcard-route-ties.ts";
import { buildAppKind } from "../services/build-app-kind.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { selectBuildPrepareWarnings } from "./build-prepare-warning.ts";
import { selectDotenvWarnings } from "./dotenv-warning.ts";
import {
  planMayHaveFrameworkEnvShadow,
  readFrameworkEnvConfig,
  selectFrameworkEnvWarnings,
} from "./framework-env-shadow.ts";
import { selectHelperCommandWarnings } from "./helper-command-warning.ts";
import { selectLowPortWarnings } from "./low-port-warning.ts";
import { phpEolWarnings } from "./php-eol.ts";
import { planHasPhpService, readPhpunitEnv, selectPhpunitEnvWarnings } from "./phpunit-env-shadow.ts";
import {
  planHasRailsService,
  readRailsDatabaseConfig,
  selectRailsDatabaseWarnings,
} from "./rails-database-env.ts";

/** The advisories a plan's services and routes earn when their containers are created. */
export const selectStartWarnings = (plan: AppPlanBase): readonly LandoCommandWarning[] => [
  ...selectLowPortWarnings(plan),
  ...selectHelperCommandWarnings(plan),
  ...selectDotenvWarnings(plan),
  ...selectBuildPrepareWarnings(plan),
  ...wildcardRouteTieWarnings(plan),
];

/** An override belongs to the app, not to each plan an accelerated start resumes or applies. */
export const publishLocalOverrideWarnings = Effect.fnUntraced(function* (root: string) {
  const { ports } = yield* scopedLandofileRuntimeInputs;
  if (ports.gitFileStates === undefined) return;
  const { warnings } = yield* checkLocalOverrideGit(root, ports.gitFileStates);
  yield* publishCommandWarnings(
    warnings.map<LandoCommandWarning>(({ file, layer, reason, message, suggestion }) => ({
      code: "LANDO_LOCAL_OVERRIDE_GIT",
      message,
      remediation: suggestion,
      context: { file, layer, reason },
    })),
  );
});

/**
 * Every operation that creates or recreates service containers publishes these for the plan it
 * will apply, before its hooks and builds, so a failing build still reports them. User plans
 * with PHP or Rails services also read the app's PHPUnit or Rails database config files, which
 * the pure selector cannot decide.
 */
export const publishStartWarnings = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const fileSystem = yield* FileSystem;
  const isUserPlan = buildAppKind(plan) === "user";
  const phpunit =
    isUserPlan && planHasPhpService(plan) ? yield* readPhpunitEnv(fileSystem, plan.root) : undefined;
  const railsDatabase =
    isUserPlan && planHasRailsService(plan)
      ? yield* readRailsDatabaseConfig(fileSystem, plan.root)
      : undefined;
  const frameworkEnv =
    isUserPlan && planMayHaveFrameworkEnvShadow(plan)
      ? yield* readFrameworkEnvConfig(fileSystem, plan.root, plan)
      : undefined;
  yield* publishCommandWarnings([
    ...selectStartWarnings(plan),
    ...(isUserPlan ? yield* unlistedWorktreeWarnings(plan, fileSystem) : []),
    ...(yield* phpEolWarnings(plan)),
    ...(phpunit === undefined ? [] : selectPhpunitEnvWarnings(plan, phpunit)),
    ...(railsDatabase === undefined ? [] : selectRailsDatabaseWarnings(plan, railsDatabase)),
    ...(frameworkEnv === undefined ? [] : selectFrameworkEnvWarnings(plan, frameworkEnv)),
  ]);
});
