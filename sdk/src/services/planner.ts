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
  AppPlanBase,
  AppRef,
  CurrentExecutableAppPlan,
  LoadScopedLandofile,
} from "../schema/index.ts";
import type {
  ProviderError,
  ProviderPlacement,
  ProviderSelectionError,
  RuntimeProviderRegistry,
} from "./provider.ts";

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

/**
 * Where planning reads the capabilities of the plan's provider, the Landofile's `provider` or else
 * the host provider.
 *
 * - `live`: the selected provider's own capabilities. Activation plans this way.
 * - `available`: live when the provider answers, else its offline declaration. A capability the
 *   declaration refuses while the provider is unreachable fails with that unavailability.
 * - `declared-first`: the offline declaration, asking the provider only when the declaration refuses
 *   a capability or is missing. When the provider cannot answer, the declared refusal stands.
 * - `placed`: capabilities the caller already holds for a provider it selected. Planning fails with
 *   `ProviderConfigError` when the plan's provider is a different one.
 */
export type PlanCapabilitySource =
  | "live"
  | "available"
  | "declared-first"
  | { readonly placed: ProviderPlacement };

export interface AppPlanOptions {
  readonly kind?: AppRef["kind"];
  readonly dataName?: string;
  readonly readOnly?: boolean;
  /** Defaults to `available`. */
  readonly capabilities?: PlanCapabilitySource;
}

export class AppPlanner extends Context.Service<
  AppPlanner,
  {
    readonly plan: (
      landofile: LoadScopedLandofile,
      options?: AppPlanOptions,
    ) => Effect.Effect<
      CurrentExecutableAppPlan,
      AppPlannerError | ProviderSelectionError,
      RuntimeProviderRegistry
    >;
  }
>()("@lando/core/AppPlanner") {}

export class BuildOrchestrator extends Context.Service<
  BuildOrchestrator,
  {
    readonly build: <P extends AppPlanBase>(
      plan: P,
      options?: BuildOptions,
    ) => Effect.Effect<P, BuildError>;
    readonly buildApp: <P extends AppPlanBase>(
      plan: P,
      options?: BuildAppOptions,
    ) => Effect.Effect<void, BuildAppError>;
  }
>()("@lando/core/BuildOrchestrator") {}
