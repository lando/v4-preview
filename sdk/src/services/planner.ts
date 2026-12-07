import { Context, type Effect } from "effect";

import type {
  AppDataIdentityError,
  BuildPhaseFailedError,
  CapabilityError,
  ConfigExpressionError,
  DataTreeOwnershipCapabilityError,
  EventError,
  FileSyncSelectionError,
  HealthcheckTargetUnsupportedError,
  LandofileValidationError,
  NotImplementedError,
  PublicationUnsupportedError,
  RouteInputError,
  RouteProviderMismatchError,
} from "../errors/index.ts";
import type {
  AppPlan,
  AppRef,
  CurrentExecutableAppPlan,
  LoadScopedLandofile,
  ProviderCapabilities,
} from "../schema/index.ts";
import type { ProviderError, ProviderSelectionError } from "./provider.ts";

export type AppPlannerError =
  | AppDataIdentityError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | LandofileValidationError
  | RouteInputError
  | RouteProviderMismatchError
  | CapabilityError
  | NotImplementedError
  | PublicationUnsupportedError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError;

export type BuildError = EventError | ProviderSelectionError | ProviderError;
export type BuildAppError = BuildError | BuildPhaseFailedError;

export interface BuildOptions {
  /**
   * Refresh referenced artifacts from their source. When a refresh fails and the
   * provider still has a local copy, the build continues with that copy and publishes
   * a warning, failing only when no local copy exists. Defaults to false: reuse local
   * copies and acquire only absent artifacts.
   */
  readonly refresh?: boolean;
}

export interface BuildAppOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export class AppPlanner extends Context.Service<
  AppPlanner,
  {
    readonly plan: (
      landofile: LoadScopedLandofile,
      providerCapabilities: ProviderCapabilities,
      options?: { readonly kind?: AppRef["kind"]; readonly dataName?: string; readonly readOnly?: boolean },
    ) => Effect.Effect<CurrentExecutableAppPlan, AppPlannerError>;
  }
>()("@lando/core/AppPlanner") {}

export class BuildOrchestrator extends Context.Service<
  BuildOrchestrator,
  {
    readonly build: (plan: AppPlan, options?: BuildOptions) => Effect.Effect<AppPlan, BuildError>;
    readonly buildApp: (plan: AppPlan, options?: BuildAppOptions) => Effect.Effect<void, BuildAppError>;
  }
>()("@lando/core/BuildOrchestrator") {}
