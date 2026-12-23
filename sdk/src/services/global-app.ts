import { Context, type Effect, type Scope } from "effect";

import type {
  AppPlacementError,
  DebuggerHostUnavailableError,
  GlobalAppError,
  GlobalDistConflictError,
  GlobalLandofilePathConflictError,
} from "../errors/index.ts";
import type {
  AbsolutePath,
  PortNumber,
  ProviderId,
  ServiceConfig,
  ServiceName,
  StartedService,
} from "../schema/index.ts";
import type { AppNetworkReconcile } from "./provider.ts";

export interface GlobalAppPaths {
  readonly root: AbsolutePath;
  readonly distLandofile: AbsolutePath;
  readonly userLandofile: AbsolutePath;
}

export interface GlobalDistResult {
  readonly path: AbsolutePath;
  readonly status: "created" | "updated" | "unchanged";
  readonly serviceIds: ReadonlyArray<string>;
}

export interface GlobalPublishEngine {
  readonly providerId: ProviderId;
  readonly fingerprint?: string;
  readonly rootless: boolean;
}

export interface GlobalPublicationEvidence {
  readonly owned: ReadonlyArray<PortNumber>;
  readonly running: ReadonlyArray<PortNumber>;
}

export class GlobalAppService extends Context.Service<
  GlobalAppService,
  {
    readonly id: "global";
    readonly root: Effect.Effect<AbsolutePath, GlobalAppError>;
    readonly ensureRoot: Effect.Effect<void, GlobalAppError, Scope.Scope>;
    /** Make the global service provider reachable before probing provider-host ports. */
    readonly ensureProviderReady?: Effect.Effect<void, GlobalAppError | AppPlacementError>;
    /** Describe the desired engine; only prepare it when requesting readiness. */
    readonly publishEngine?: (options: {
      readonly ready: boolean;
    }) => Effect.Effect<GlobalPublishEngine, GlobalAppError | AppPlacementError>;
    /**
     * Provider holding the applied global plan for the canonical global root, else the host provider.
     * Reads applied state only; never constructs or initializes a runtime.
     */
    readonly providerId: Effect.Effect<ProviderId, GlobalAppError>;
    readonly paths: Effect.Effect<GlobalAppPaths, GlobalAppError>;
    readonly ensureUserLandofile: Effect.Effect<
      { readonly path: AbsolutePath; readonly created: boolean },
      GlobalAppError | GlobalLandofilePathConflictError
    >;
    /** Restart an existing running global service so it reloads externally stored configuration. */
    readonly restartRunningService?: (service: ServiceName) => Effect.Effect<boolean, GlobalAppError>;
    /**
     * Bring a running global service's membership of app networks in line with the applied apps on
     * its provider, read fresh under the leaf `router-app-networks` lock: every applied app except
     * the global app receives it, carrying the exact route hostnames of every applied routed app;
     * with no such name it joins no app network. Returns undefined without acting when the service
     * is not running or the provider lacks `appNetworkAttach`.
     */
    readonly reconcileAppNetworks?: (
      service: ServiceName,
    ) => Effect.Effect<AppNetworkReconcile | undefined, GlobalAppError>;
    readonly ensureRunning: (
      services: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyArray<StartedService>,
      GlobalAppError | AppPlacementError | DebuggerHostUnavailableError
    >;
    /** Read-only provider-host TCP occupancy for published port candidates. */
    readonly occupiedPublishPorts?: (
      ports: ReadonlyArray<PortNumber>,
    ) => Effect.Effect<ReadonlyArray<PortNumber>, GlobalAppError | AppPlacementError>;
    /** Ownership-verified TCP publications. Includes stopped services when the provider can verify them. */
    readonly ownedPublishPorts?: (
      service: ServiceName,
      ports: ReadonlyArray<PortNumber>,
    ) => Effect.Effect<ReadonlyArray<PortNumber>, GlobalAppError>;
    /** Inspect owned TCP publications and identify which are assigned to a running service. */
    readonly observePublishPorts?: (
      service: ServiceName,
      ports: ReadonlyArray<PortNumber>,
      bindAddress?: string,
    ) => Effect.Effect<GlobalPublicationEvidence, GlobalAppError>;
    readonly regenerateDist: (input?: {
      readonly services?: Record<string, ServiceConfig>;
      readonly content?: string;
    }) => Effect.Effect<GlobalDistResult, GlobalAppError | GlobalDistConflictError>;
  }
>()("@lando/core/GlobalAppService") {}
