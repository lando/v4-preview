import { Context, type Effect } from "effect";
import type {
  AppDataIdentityError,
  BuildPhaseFailedError,
  CapabilityError,
  ConfigExpressionError,
  DataTreeOwnershipCapabilityError,
  EventError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  FileSyncSelectionError,
  HealthcheckTargetUnsupportedError,
  HostApprovalRequiredError,
  LandofileValidationError,
  NotImplementedError,
  PublicationUnsupportedError,
  RouteInputError,
  RouteProviderMismatchError,
  StateStoreError,
} from "../errors/index.ts";
import type {
  AppPlanBase,
  AppRef,
  CurrentExecutableAppPlan,
  LoadScopedLandofile,
  StartedServiceArtifact,
} from "../schema/index.ts";
import type {
  ProviderError,
  ProviderPlacement,
  ProviderSelectionError,
  RuntimeProviderRegistry,
} from "./provider.ts";

/** `StateStoreError`: the folder is named like a workspace, and the record of workspaces can't be read. */
export type AppPlannerError =
  | HostApprovalRequiredError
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
  | ConfigExpressionError
  | StateStoreError;

/** `HostApprovalRequiredError`: a build secret's host file changed after the project was approved. */
export type BuildError =
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | EventError
  | HostApprovalRequiredError
  | ProviderSelectionError
  | ProviderError;
export type BuildAppError =
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | EventError
  | ProviderSelectionError
  | ProviderError
  | BuildPhaseFailedError;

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

/** A built plan with the invocation-local artifact outcome of each service it resolved. */
export interface BuiltPlan<P extends AppPlanBase = AppPlanBase> {
  readonly plan: P;
  readonly artifacts: ReadonlyMap<string, StartedServiceArtifact>;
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

/**
 * What the caller does with the plan.
 *
 * - `create`: the caller may create the plan's containers, so every provider capability the create
 *   request needs is validated and its refusal fails planning.
 * - `existing`: the caller acts on containers the app already has, such as `exec`, tooling, or a
 *   command that reads them. Planning derives the same fields and skips the refusals that only
 *   describe what the provider would have to create.
 *
 * A refusal a plan field depends on, such as a service type that resolves only with a capability,
 * a project-user mapping, or data-tree ownership, fails planning for either purpose. A plan made
 * for `existing` is never an activation target: start, restart, and rebuild plan `create`, and
 * activation replans a target built from a plan it did not make for creation.
 */
export type AppPlanPurpose = "create" | "existing";

export interface AppPlanOptions {
  readonly kind?: AppRef["kind"];
  readonly dataName?: string;
  readonly readOnly?: boolean;
  /** Defaults to `available`. */
  readonly capabilities?: PlanCapabilitySource;
  readonly purpose: AppPlanPurpose;
}

export class AppPlanner extends Context.Service<
  AppPlanner,
  {
    readonly plan: (
      landofile: LoadScopedLandofile,
      options: AppPlanOptions,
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
    ) => Effect.Effect<BuiltPlan<P>, BuildError>;
    readonly buildApp: <P extends AppPlanBase>(
      plan: P,
      options?: BuildAppOptions,
    ) => Effect.Effect<void, BuildAppError>;
  }
>()("@lando/core/BuildOrchestrator") {}
