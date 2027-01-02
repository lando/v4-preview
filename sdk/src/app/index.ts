import type { Schema } from "effect";
// `@lando/sdk/app` — stable App-handle contract surface for embedding hosts.
//
// These are the canonical, semver-stable contracts an embedding host consumes
// when it resolves an app once and drives lifecycle/introspection/tooling/
// config/logs/event operations through a single handle. `@lando/core` owns the
// implementations returned by `resolveApp` / `openLandoRuntime` and re-exports
// these types. The handle is **opaque/branded**: hosts consume `App` values
// they are handed; they do not structurally implement the interface, which keeps
// future method additions non-breaking inside the 4.x line.

import type { Effect, Scope, Stream } from "effect";

import type {
  AppDataIdentityError,
  AppIdCollisionError,
  AppIdReservedError,
  AppLockTimeoutError,
  AppPlacementError,
  AppResolveError,
  AppWorktreeError,
  AppliedStateVersionError,
  BunShellScriptEmptyError,
  BunShellScriptFrontMatterError,
  CaError,
  CacheError,
  CommandAliasConflictError,
  CommandConfirmationError,
  ConfigError,
  ConfigWriteConflictError,
  DebuggerHostUnavailableError,
  EventError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  FileSyncDriftError,
  FileSyncStartError,
  FileSyncStopError,
  GlobalAutoStartError,
  GpgAgentTransportError,
  GpgAgentUnavailableError,
  HostApprovalRequiredError,
  HostProxySocketStaleError,
  HostProxyTransportUnavailableError,
  Lando3LandofileDetected,
  LandoCommandError,
  LandofileDialectMixError,
  LandofileEventInvocationDepthError,
  LandofileEventLifecycleReentryError,
  LandofileEventStepFailedError,
  LandofileEventsSkippedError,
  LandofileFormConflictError,
  LandofileIncludeError,
  LandofileLoadError,
  LandofileLockMismatchError,
  LandofileNotFoundError as LandofileMissingError,
  LandofileParseError,
  LandofileSandboxError,
  LandofileTimeoutError,
  LandofileValidationError,
  LandofileVersionConstraintError,
  LandofileWriteValidationError,
  ManagedFileError,
  ManagedFileTransactionError,
  NoProviderInstalledError,
  NotImplementedError,
  PendingStartScopeError,
  ProviderConfigError,
  ProviderUnavailableError,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
  RemoteError,
  RemoteProtectedEnvError,
  RemoteProviderUnavailableError,
  RouteUrlBindingError,
  RouterPortPinMismatch,
  RouterPortsExhausted,
  RouterWatcherError,
  ScratchAppError,
  ScratchSourceUnresolvedError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceDataMigrationError,
  ServiceDataVersionError,
  ServiceNotFoundError,
  ServiceNotReadyError,
  ServiceParkError,
  ServiceRestorePointError,
  ServiceStorageResetError,
  ShellExecError,
  ShellScriptOutsideRootError,
  SshAgentTransportError,
  SshAgentUnavailableError,
  StateStoreError,
  ToolingCompileError,
  ToolingDisabledError,
  ToolingExecError,
  ToolingInputError,
  TunnelProviderUnavailableError,
  VolumeOperationError,
} from "../errors/index.ts";

type LandofileNotFoundError = LandofileMissingError | LandofileFormConflictError;

import type {
  AbsolutePath,
  AppPlan,
  AppRef,
  AppRemoteEntry,
  AppRemoteMutationResult,
  AppWorktreeDestroyResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  AppliedAppPlan,
  ConfigLintResult,
  CreateWorktreeOptions,
  DatasetKind,
  DestroyAppResult,
  DestroyWorktreeOptions,
  Environment,
  ExecAppResult,
  InfoAppResult,
  LandofileShape,
  PreviewAppResult,
  ProviderId,
  RebuildAppResult,
  RemoteConfig,
  RemoteEnvironment,
  RemoteTestResult,
  RestartAppResult,
  ServiceInfo,
  ServiceInfoLogSource,
  ServiceName,
  ShareStopAppResult,
  StartAppResult,
  StopAppResult,
  StorageListResult,
  StoragePruneResult,
  StorageResetAppResult,
  StorageResetRequest,
  SyncResult,
  ToolingResult,
  TunnelSession,
  TunnelTarget,
} from "../schema/index.ts";
import type { LandoEvent } from "../services/events.ts";

export type {
  AppCheckpointInfo,
  AppCheckpointListResult,
  AppCheckpointRemovalResult,
  AppCheckpointRestoreResult,
  AppRemoteEntry,
  AppRemoteMutationResult,
  AppWorktreeDestroyResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  BuiltImageCleanup,
  ConfigLintResult,
  CreateWorktreeOptions,
  DestroyAppResult,
  DestroyWorktreeOptions,
  EndpointRef,
  ExecAppResult,
  InfoAppAgentEnv,
  InfoAppHostProxy,
  InfoAppPage,
  InfoAppResult,
  InfoAppliedStateIssue,
  LandofileEventsOutcome,
  PreviewAppResult,
  RebuildAppResult,
  RemoteEnvironment,
  RemoteTestResult,
  RestartAppResult,
  ServiceConnection,
  ServiceRoute,
  ServiceState,
  ShareStopAppResult,
  StartAppResult,
  StartedService,
  StopAppResult,
  StorageListResult,
  StoragePruneResult,
  StorageResetAppResult,
  StorageResetApproval,
  StorageResetRequest,
  StorageResetScope,
  SyncResult,
  ToolingResult,
  TunnelSession,
} from "../schema/index.ts";

import type {
  AppPlanner,
  CacheService,
  CommandRegistry,
  ConfigService,
  DataMover,
  DataMoverError,
  DatasetServiceError,
  Downloader,
  EventService,
  FileSystem,
  FileSystemError,
  GlobalAppService,
  LandofileService,
  Logger,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  PluginTrustStore,
  PrivilegeService,
  ProcessRunner,
  RemoteSourceError,
  Renderer,
  RuntimeProvider,
  RuntimeProviderRegistry,
  StateStore,
  Telemetry,
  ToolingEngine,
  TunnelError,
} from "../services/index.ts";
import type { LandofileServiceError, UserLandofileError } from "../services/landofile.ts";
import type { AppPlannerError, BuildAppError, BuildError } from "../services/planner.ts";
import type { LogChunk, ProviderError, ProviderSelectionError } from "../services/provider.ts";
import type { ScratchAcquireInput, ScratchAppService, ScratchHandle } from "../services/scratch.ts";

/**
 * App-tier services used by the default type of `LandoRuntime`. The public
 * runtime factory infers the services of its selected bootstrap tier.
 */
export type LandoRuntimeServices =
  | import("../services/host-assets.ts").ContainerHelperAssets
  | Logger
  | Renderer
  | Telemetry
  | ConfigService
  | FileSystem
  | CacheService
  | ManagedFileService
  | PathsService
  | PluginTrustStore
  | PrivilegeService
  | ProcessRunner
  | Downloader
  | StateStore
  | PluginRegistry
  | RuntimeProvider
  | RuntimeProviderRegistry
  | GlobalAppService
  | LandofileService
  | CommandRegistry
  | AppPlanner
  | DataMover
  | EventService
  | ToolingEngine;

/**
 * Selects the app a handle resolves to. Precedence is `id > landofile > root >
 * cwd`. Passing more than one field is allowed only when the higher-precedence
 * field validates against the lower; a mismatch fails with `AppResolveError`. A
 * decoded `LandofileShape` selector MUST carry an explicit `root`. A missing
 * selector resolves from the retained runtime `cwd` (or the runtime's acquired
 * scratch app, when constructed with the `scratch` option).
 *
 * Distinct from the provider-tier `AppSelector` in `@lando/sdk/services`, which
 * targets an already-resolved app/plan for provider operations.
 */
export type AppSelector =
  | { readonly id: string; readonly root?: AbsolutePath; readonly cwd?: AbsolutePath }
  | { readonly landofile: AbsolutePath; readonly root?: AbsolutePath; readonly cwd?: AbsolutePath }
  | { readonly landofile: LandofileShape; readonly root: AbsolutePath; readonly cwd?: AbsolutePath }
  | { readonly root: AbsolutePath; readonly cwd?: AbsolutePath }
  | { readonly cwd: AbsolutePath };

export interface StartAppOptions {
  /** Skip physical database restore points before in-place upgrades. */
  readonly noSnapshot?: boolean;
  readonly reconcile?: boolean;
  readonly signal?: AbortSignal;
  /**
   * Start only these planned services and their prerequisites. Unknown or empty
   * names fail with `ServiceNotFoundError` before any mutation.
   */
  readonly services?: ReadonlyArray<ServiceName>;
  /**
   * Park the named `services`: their containers run Lando's holding process in place of the
   * service's own, so a shell or tool can run before the service's command works. Their
   * prerequisites start normally. Requires a non-empty `services`; the next start that does not
   * park a service runs its own process again.
   */
  readonly park?: boolean;
  /**
   * App-handle start mode. Defaults to `false`. When omitted or `false`, the
   * handle keeps the started resources alive in a managed scope and tears them
   * down on whole-app `stop`/`restart`/`destroy` or runtime-scope close. A
   * `destroy` that forgets records for possible running containers holds that
   * scope instead of closing it, even if a retry verifies removal on the
   * connected store. A plain start admitted after the hold (neither
   * `reconcile` nor `detached`) owns a new scope, and a verified `destroy`
   * closes only that one. Whole-app `stop`/`restart`, a `reconcile` or
   * `detached` start, a whole-app rebuild once it has halted the app, or
   * runtime-scope close still ends a held scope. When `true`, the
   * handle starts provider resources without registering a handle-owned stop
   * finalizer (matching CLI detached-start semantics). Ignored by the
   * `@lando/core/cli` `startApp` operation, which never manages a scope.
   */
  readonly detached?: boolean;
}

export type AppPlanResolutionError = UserLandofileError | ProviderSelectionError | AppPlannerError;

export type StartAppError =
  | AppIdCollisionError
  | AppPlacementError
  | AppResolveError
  | CaError
  | FileSystemError
  | ServiceNotReadyError
  | ServiceParkError
  | ServiceDataVersionError
  | ServiceDataMigrationError
  | ServiceRestorePointError
  | UserLandofileError
  | AppPlannerError
  | ProviderSelectionError
  | BuildAppError
  | ManagedFileError
  | LandofileEventLifecycleReentryError
  | LandofileEventInvocationDepthError
  | LandofileEventStepFailedError
  | ToolingCompileError
  | FileSyncDriftError
  | FileSyncStartError
  | FileSyncStopError
  | GlobalAutoStartError
  | PendingStartScopeError
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError
  | SshAgentUnavailableError
  | SshAgentTransportError
  | GpgAgentUnavailableError
  | GpgAgentTransportError
  | DebuggerHostUnavailableError
  | HostProxySocketStaleError
  | HostProxyTransportUnavailableError
  | LandoCommandError
  | ProxyApplyError
  | RouteUrlBindingError
  | ProxyError
  | ProxySetupError
  | RouterPortPinMismatch
  | RouterPortsExhausted
  | RouterWatcherError
  | AppLockTimeoutError
  | ServiceNotFoundError
  | StateStoreError
  | VolumeOperationError;

export interface StopAppOptions {
  /**
   * Stop only these planned services. Unknown or empty names fail with `ServiceNotFoundError`;
   * an omitted or empty list stops the whole app.
   */
  readonly services?: ReadonlyArray<ServiceName>;
}

export type StopAppError =
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | AppPlacementError
  | ProxyApplyError
  | ProxyError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | AppPlannerError
  | BuildError
  | ManagedFileTransactionError
  | AppIdReservedError
  | AppResolveError
  | LandofileEventLifecycleReentryError
  | LandofileEventInvocationDepthError
  | LandofileEventStepFailedError
  | ToolingCompileError
  | FileSyncDriftError
  | FileSyncStartError
  | FileSyncStopError
  | LandofileNotFoundError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | LandoCommandError
  | AppLockTimeoutError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | StateStoreError
  | VolumeOperationError;

export interface RestartAppOptions {
  /** Skip physical database restore points before in-place upgrades. */
  readonly noSnapshot?: boolean;
  readonly reconcile?: boolean;
  readonly signal?: AbortSignal;
  /** Restart only these planned services. Unknown names fail with `ServiceNotFoundError`. */
  readonly services?: ReadonlyArray<ServiceName>;
}

export type RestartAppError = StartAppError | AppResolveError | ProviderError;

/** The start, restart, or rebuild to preview, with the options that change what it does. */
export interface PreviewAppOptions {
  readonly operation: PreviewAppResult["operation"];
  /** The same selection the real operation takes; omitted or empty covers the whole app. */
  readonly services?: ReadonlyArray<ServiceName>;
  /** Preview a parked start. Only for `start`. */
  readonly park?: boolean;
  /** Preview a start or restart that replaces every container. A rebuild always does. */
  readonly reconcile?: boolean;
}

export type PreviewAppError = RestartAppError;

export interface RebuildAppOptions {
  /** Skip physical database restore points before in-place upgrades. */
  readonly noSnapshot?: boolean;
  readonly services?: ReadonlyArray<ServiceName>;
  readonly signal?: AbortSignal;
}

export type RebuildAppError = StartAppError | AppResolveError;

export interface ResetStorageOptions extends StorageResetRequest {
  readonly services: readonly [ServiceName, ...ServiceName[]];
  readonly signal?: AbortSignal;
}

export type StorageResetAppError = StartAppError | AppResolveError | ServiceStorageResetError;
export type StorageListError =
  | AppPlanResolutionError
  | AppliedStateVersionError
  | AppPlacementError
  | AppResolveError
  | StateStoreError;

export interface PruneStorageOptions {
  /** Approval tokens from storage.list(). When omitted, freeze the current candidates without prompting. */
  readonly approved?: readonly string[];
  readonly signal?: AbortSignal;
}

export type StoragePruneError =
  | AppPlanResolutionError
  | EventError
  | AppDataIdentityError
  | AppLockTimeoutError
  | AppPlacementError
  | AppResolveError
  | AppliedStateVersionError
  | FileSyncStartError
  | FileSyncStopError
  | ProviderError
  | StateStoreError;

export interface AppStorageApi {
  /** Read the desired stores and observe unused volumes without preparing the runtime. */
  readonly list: () => Effect.Effect<StorageListResult, StorageListError>;
  /** Remove unused volumes and their verified removed-service holders, without taking a snapshot. */
  readonly prune: (options?: PruneStorageOptions) => Effect.Effect<StoragePruneResult, StoragePruneError>;
  /** Reset the selected stores without a snapshot, then start the affected services. */
  readonly reset: (
    options: ResetStorageOptions,
  ) => Effect.Effect<StorageResetAppResult, StorageResetAppError>;
}

export interface DestroyAppOptions {
  readonly providerId?: ProviderId;
  readonly volumes?: boolean;
  readonly purgeCaches?: boolean;
  readonly purgeSnapshots?: boolean;
  readonly yes?: boolean;
}

export type DestroyAppError =
  | StopAppError
  | LandofileEventsSkippedError
  | ProxyError
  | StateStoreError
  | CacheError
  | DataMoverError
  | ProviderSelectionError;

export interface InfoAppOptions {
  readonly deep?: boolean;
  /** Describe the container create request the next `lando start` would send for each service. */
  readonly createConfig?: boolean;
  readonly services?: ReadonlyArray<ServiceName>;
  readonly path?: string;
  readonly filters?: ReadonlyArray<string>;
}

export type InfoServiceStatus = ServiceInfo["status"];
export type InfoLogSourceAvailability = ServiceInfoLogSource["availability"];
export type InfoLogSource = ServiceInfoLogSource;
export type InfoAppService = ServiceInfo;

export type InfoAppError =
  | AppPlacementError
  | StateStoreError
  | AppResolveError
  | UserLandofileError
  | AppPlannerError
  | ProviderSelectionError
  | ProviderError
  | LandoCommandError
  | ProxyError;

export interface ExecAppOptions {
  readonly service?: string;
  readonly command: ReadonlyArray<string>;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: Environment;
  readonly interactive?: boolean;
  readonly tty?: boolean;
}

export type ExecAppError =
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | AppPlacementError
  | UserLandofileError
  | AppPlannerError
  | ProviderSelectionError
  | ProviderError
  | ToolingExecError;

/**
 * Tooling invocation options. The tool id is passed as the first positional
 * argument to `app.tooling(id, options?)`, so it is not part of this object.
 */
export interface ToolingOptions {
  readonly input?: import("../schema/tooling-input.ts").ToolingInvocationInput;
  readonly expectedInputRevision?: import("../schema/tooling-input.ts").ToolingInputRevision;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: Environment;
  readonly cacheRoot?: string;
  /** Explicitly request a provider PTY. Omission remains noninteractive. */
  readonly tty?: boolean;
  /**
   * Approves a task or script declared `destructive: true`, which otherwise fails with
   * `CommandConfirmationError` before it runs. The library never asks. Other tasks ignore it.
   */
  readonly yes?: boolean;
}

export type ToolingError =
  | StartAppError
  | CommandAliasConflictError
  | CommandConfirmationError
  | ProviderError
  | BunShellScriptEmptyError
  | BunShellScriptFrontMatterError
  | HostApprovalRequiredError
  | ShellExecError
  | ShellScriptOutsideRootError
  | ToolingDisabledError
  | ToolingInputError
  | ToolingExecError;

export interface LogsAppOptions {
  /**
   * Read only these planned services. Omitted or empty reads every service; an
   * unknown or empty name fails before any logs are read.
   */
  readonly services?: ReadonlyArray<ServiceName>;
  readonly follow?: boolean;
  readonly tail?: number;
  readonly since?: string;
  /** Restrict the stream to a single declared source id (or the implicit `console`). */
  readonly source?: string;
}

export type LogsAppError =
  | AppPlacementError
  | StateStoreError
  | AppResolveError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | AppPlannerError
  | ProviderSelectionError
  | ProviderError
  | ManagedFileTransactionError
  | AppIdReservedError
  | LandofileNotFoundError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | LandoCommandError
  | ToolingExecError;

export interface RemoteSyncOptions {
  readonly remote?: string;
  readonly env?: string;
  readonly only?: ReadonlyArray<DatasetKind>;
  readonly noSnapshot?: boolean;
  readonly force?: boolean;
  /** Approve the overwrite. Without it the host's InteractionService is asked, or the call fails. */
  readonly yes?: boolean;
  /** Never ask. It is not consent: without `yes` the call fails. */
  readonly noInteractive?: boolean;
}

export type PullAppOptions = RemoteSyncOptions;
export type PushAppOptions = RemoteSyncOptions;

export interface ShareAppOptions {
  readonly target?: TunnelTarget;
  readonly provider?: string;
  readonly detach?: boolean;
  readonly yes?: boolean;
}

export interface ShareStopAppOptions {
  readonly sessionId: string;
  readonly provider?: string;
  readonly force?: boolean;
}

export type ShareAppError =
  | TunnelError
  | TunnelProviderUnavailableError
  | AppResolveError
  | StateStoreError
  | Schema.SchemaError;

export type RemoteSyncError = UserLandofileError | RemoteSourceError | DatasetServiceError | DataMoverError;

export type PullAppError =
  | RemoteSyncError
  | CommandConfirmationError
  | AppPlanResolutionError
  | AppResolveError
  | StateStoreError;
export type PushAppError = PullAppError | RemoteProtectedEnvError | RemoteProviderUnavailableError;

export interface AppRemoteMutationOptions {
  readonly name: string;
  readonly config: RemoteConfig;
}

export interface AppRemoteRemoveOptions {
  readonly name: string;
}

export interface AppRemoteTestOptions {
  readonly remote?: string;
  readonly env?: string;
}

export interface AppRemoteSetupOptions extends AppRemoteTestOptions {
  readonly force?: boolean;
}

type RemoteMutationError =
  | LandofileServiceError
  | AppLockTimeoutError
  | StateStoreError
  | ConfigError
  | ConfigWriteConflictError
  | LandofileWriteValidationError
  | RemoteError;

export interface AppRemoteApi {
  readonly list: () => Effect.Effect<ReadonlyArray<AppRemoteEntry>, UserLandofileError>;
  readonly add: (
    options: AppRemoteMutationOptions,
  ) => Effect.Effect<AppRemoteMutationResult, RemoteMutationError>;
  readonly remove: (
    options: AppRemoteRemoveOptions,
  ) => Effect.Effect<AppRemoteMutationResult, RemoteMutationError>;
  readonly test: (options?: AppRemoteTestOptions) => Effect.Effect<RemoteTestResult, RemoteSyncError>;
  readonly setup: (options?: AppRemoteSetupOptions) => Effect.Effect<RemoteTestResult, RemoteSyncError>;
  readonly env: {
    readonly list: (
      options?: AppRemoteTestOptions,
    ) => Effect.Effect<ReadonlyArray<RemoteEnvironment>, RemoteSyncError>;
  };
}

export interface AppConfigLintOptions {
  readonly cwd?: string;
}

export interface AppConfigApi {
  readonly lint: (
    options?: AppConfigLintOptions,
  ) => Effect.Effect<
    ConfigLintResult,
    | LandofileNotFoundError
    | LandofileValidationError
    | NotImplementedError
    | import("../errors/app.ts").AppDataIdentityError
  >;
}

/**
 * Event sub-API of an `App` handle. `subscribe` opens a scoped stream of
 * lifecycle events; the caller's `Scope` owns the subscription lifetime.
 */
export interface AppEventsApi {
  readonly subscribe: (name?: string) => Stream.Stream<LandoEvent, EventError, Scope.Scope>;
}

declare const AppBrand: unique symbol;

/**
 * A stable, Effect-native handle to one resolved Lando app. Returned by
 * `resolveApp` / `runtime.app`; the implementation is owned by `@lando/core`
 * and is opaque/branded so hosts consume handles but do not implement this
 * interface structurally.
 *
 * A Landofile-backed handle uses its captured hooks. Resolve the app again to
 * pick up edits. A handle resolved from applied state has no captured hooks;
 * teardown only uses hooks replanned from a Landofile matching that app.
 *
 * One-shot methods have `R = never` after binding because the handle already
 * carries the runtime. Methods that expose live resources (`exec`, `tooling`,
 * foreground `share`, `logs`, `events.subscribe`) keep `Scope.Scope` in `R` so
 * the host owns the subscription/resource lifetime.
 */
export interface App {
  readonly [AppBrand]: never;
  readonly id: string;
  readonly ref: AppRef;
  readonly root: AbsolutePath;
  /**
   * The plan this handle was resolved with: a desired plan when the app's Landofile was
   * read, or the provider's applied record when only that state was available. Applied
   * records never carry event steps, so lifecycle work that runs hooks needs a desired plan.
   */
  readonly plan: Effect.Effect<AppPlan | AppliedAppPlan, AppResolveError>;
  readonly start: (options?: StartAppOptions) => Effect.Effect<StartAppResult, StartAppError>;
  readonly stop: (options?: StopAppOptions) => Effect.Effect<StopAppResult, StopAppError>;
  /**
   * What `start`, `restart`, or `rebuild` would change, by the decisions the real operation makes.
   * Starts, builds, pulls, writes, and asks nothing; what cannot be known ahead is reported as open.
   */
  readonly previewChanges: (options: PreviewAppOptions) => Effect.Effect<PreviewAppResult, PreviewAppError>;
  readonly restart: (options?: RestartAppOptions) => Effect.Effect<RestartAppResult, RestartAppError>;
  readonly rebuild: (options?: RebuildAppOptions) => Effect.Effect<RebuildAppResult, RebuildAppError>;
  readonly destroy: (options?: DestroyAppOptions) => Effect.Effect<DestroyAppResult, DestroyAppError>;
  readonly info: (options?: InfoAppOptions) => Effect.Effect<InfoAppResult, InfoAppError>;
  readonly exec: (options: ExecAppOptions) => Effect.Effect<ExecAppResult, ExecAppError, Scope.Scope>;
  readonly tooling: (
    id: string,
    options?: ToolingOptions,
  ) => Effect.Effect<ToolingResult, ToolingError, Scope.Scope>;
  readonly logs: (options?: LogsAppOptions) => Stream.Stream<LogChunk, LogsAppError, Scope.Scope>;
  readonly pull: (options?: PullAppOptions) => Effect.Effect<SyncResult, PullAppError>;
  readonly push: (options?: PushAppOptions) => Effect.Effect<SyncResult, PushAppError>;
  readonly share: (options?: ShareAppOptions) => Effect.Effect<TunnelSession, ShareAppError, Scope.Scope>;
  readonly shareList: () => Effect.Effect<ReadonlyArray<TunnelSession>, ShareAppError>;
  readonly shareStop: (options: ShareStopAppOptions) => Effect.Effect<ShareStopAppResult, ShareAppError>;
  readonly remote: AppRemoteApi;
  readonly storage: AppStorageApi;
  readonly config: AppConfigApi;
  readonly events: AppEventsApi;
}

/** Resolution union for `runtime.scratch`. */
export type ScratchAcquireError =
  | ExecutionPolicyError
  | ExecutionSessionClosedError
  | RouteUrlBindingError
  | DebuggerHostUnavailableError
  | ScratchAppError
  | AppPlacementError
  | ScratchSourceUnresolvedError
  | LandofileVersionConstraintError;

/** Failures exposed by the retained worktree operations. */
export type WorktreeOperationError = AppWorktreeError | LandofileFormConflictError;

/** Worktree operations use the source directory captured when the runtime was opened. */
export interface WorktreesApi {
  readonly create: (options: CreateWorktreeOptions) => Effect.Effect<AppWorktreeInfo, WorktreeOperationError>;
  readonly list: () => Effect.Effect<AppWorktreeListResult, WorktreeOperationError>;
  /** An explicit library call authorizes teardown; host prompts are a CLI concern. */
  readonly destroy: (
    options: DestroyWorktreeOptions,
  ) => Effect.Effect<AppWorktreeDestroyResult, WorktreeOperationError>;
}

/**
 * The object returned by `openLandoRuntime`. Its methods are bound to a single
 * retained runtime acquisition held in the caller's `Scope`. `Services` are
 * the requirements the runtime satisfies when it runs a program.
 */
export interface LandoRuntime<Services = LandoRuntimeServices | ScratchAppService> {
  readonly app: (selector?: AppSelector) => Effect.Effect<App, AppResolveError>;
  readonly scratch: (
    input: ScratchAcquireInput,
  ) => Effect.Effect<ScratchHandle, ScratchAcquireError, Scope.Scope>;
  readonly worktrees: WorktreesApi;
  readonly run: <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Services>>;
}
