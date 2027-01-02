import { describe, expect, test } from "bun:test";
import type {
  AppPlanResolutionError,
  ExecAppError,
  InfoAppError,
  LogsAppError,
  StartAppError,
  StopAppError,
  ToolingError,
} from "@lando/sdk/app";
import type {
  AppIdReservedError,
  AppLockTimeoutError,
  AppResolveError,
  BuildPhaseFailedError,
  BunShellScriptEmptyError,
  BunShellScriptFrontMatterError,
  CapabilityError,
  CommandAliasConflictError,
  ComposeKeyRejectedError,
  ConfigExpressionError,
  DataTreeOwnershipCapabilityError,
  DebuggerHostUnavailableError,
  EventError,
  FileSyncDriftError,
  FileSyncSelectionError,
  FileSyncStartError,
  FileSyncStopError,
  GlobalAutoStartError,
  GpgAgentTransportError,
  GpgAgentUnavailableError,
  HealthcheckTargetUnsupportedError,
  HostApprovalRequiredError,
  HostProxySocketStaleError,
  HostProxyTransportUnavailableError,
  Lando3LandofileDetected,
  LandoCommandError,
  LandofileDialectMixError,
  LandofileEventInvocationDepthError,
  LandofileEventLifecycleReentryError,
  LandofileEventStepFailedError,
  LandofileFormConflictError,
  LandofileImportRefMisuseError,
  LandofileIncludeError,
  LandofileLoadError,
  LandofileLoadExpressionError,
  LandofileLoadLimitError,
  LandofileLoadOutsideRootError,
  LandofileLockMismatchError,
  LandofileNotFoundError,
  LandofileParseError,
  LandofileSandboxError,
  LandofileTimeoutError,
  LandofileValidationError,
  LandofileVersionConstraintError,
  ManagedFileTransactionError,
  NoProviderInstalledError,
  NotImplementedError,
  PendingStartScopeError,
  ProviderConfigError,
  ProviderUnavailableError,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
  PublicationUnsupportedError,
  RouteInputError,
  RouteProviderMismatchError,
  RouterPortPinMismatch,
  RouterPortsExhausted,
  RouterWatcherError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreError,
  SecretStoreUnavailableError,
  ServiceNotFoundError,
  ServiceNotReadyError,
  ShellExecError,
  ShellScriptOutsideRootError,
  SshAgentTransportError,
  SshAgentUnavailableError,
  StateStoreError,
  ToolingCompileError,
  ToolingDisabledError,
  ToolingExecError,
  ToolingInputError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import type {
  AppPlanner,
  AppPlannerError,
  BuildAppError,
  BuildError,
  BuildOrchestrator,
  LandofileService,
  LandofileServiceError,
  ProviderError,
  ProviderSelectionError,
  RuntimeProviderRegistry,
  SecretStoreShape,
  ShellInteractiveSpec,
  UserLandofileError,
} from "@lando/sdk/services";
import type { Context, Effect } from "effect";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(value: T): T => value;
type ServiceOf<T> = T extends Context.Service<infer _Id, infer _Service> ? Context.Service.Shape<T> : never;
type ErrOf<E extends Effect.Effect<unknown, unknown, unknown>> = Effect.Error<E>;

// allow: SIZE_OK — independent verbatim union fixtures must stay in the requested single SDK test file.
// Given: these member lists are frozen from the pre-refactor contracts, not derived from them.
type LegacyAppPlannerChannel =
  | HostApprovalRequiredError
  | import("@lando/sdk/errors").AppDataIdentityError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | LandofileValidationError
  | RouteInputError
  | CapabilityError
  | NotImplementedError
  | PublicationUnsupportedError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError
  | import("@lando/sdk/errors").StateStoreError;

type LegacyBuildChannel =
  | HostApprovalRequiredError
  | EventError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError;

type LegacyBuildAppChannel =
  | BuildPhaseFailedError
  | EventError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError;

type LegacyDiscoverChannel =
  | ConfigExpressionError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | LandofileNotFoundError
  | LandofileParseError
  | LandofileValidationError
  | RouteInputError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileFormConflictError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileImportRefMisuseError
  | LandofileLoadLimitError
  | LandofileLoadOutsideRootError
  | NotImplementedError
  | ComposeKeyRejectedError
  | ManagedFileTransactionError;

// The app contract's local LandofileNotFoundError alias includes LandofileFormConflictError.
type LegacyStartAppError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | BuildPhaseFailedError
  | ComposeKeyRejectedError
  | EventError
  | LandofileEventLifecycleReentryError
  | LandofileEventInvocationDepthError
  | LandofileEventStepFailedError
  | ToolingCompileError
  | FileSyncDriftError
  | FileSyncStartError
  | FileSyncStopError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLoadExpressionError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NotImplementedError
  | CapabilityError
  | ConfigExpressionError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | GlobalAutoStartError
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError
  | SshAgentUnavailableError
  | SshAgentTransportError
  | GpgAgentUnavailableError
  | GpgAgentTransportError
  | HostProxySocketStaleError
  | HostProxyTransportUnavailableError
  | LandoCommandError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProxyApplyError
  | ProxyError
  | ProxySetupError
  | ProviderUnavailableError
  | RouterPortPinMismatch
  | RouterPortsExhausted
  | RouterWatcherError
  | AppLockTimeoutError
  | StateStoreError
  | VolumeOperationError;

type LegacyStopAppError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | AppResolveError
  | EventError
  | LandofileEventLifecycleReentryError
  | LandofileEventInvocationDepthError
  | LandofileEventStepFailedError
  | ToolingCompileError
  | FileSyncDriftError
  | FileSyncStartError
  | FileSyncStopError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NotImplementedError
  | CapabilityError
  | ConfigExpressionError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | LandoCommandError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | AppLockTimeoutError
  | StateStoreError
  | VolumeOperationError;

type LegacyInfoAppError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | ComposeKeyRejectedError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLoadExpressionError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NotImplementedError
  | CapabilityError
  | ConfigExpressionError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | LandoCommandError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProxyError
  | ProviderUnavailableError;

type LegacyExecAppError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | ComposeKeyRejectedError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLoadExpressionError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NoProviderInstalledError
  | NotImplementedError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | ConfigExpressionError
  | ToolingExecError;

type LegacyToolingError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | CommandAliasConflictError
  | import("@lando/sdk/errors").CommandConfirmationError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | LandofileEventLifecycleReentryError
  | LandofileEventInvocationDepthError
  | LandofileEventStepFailedError
  | BunShellScriptEmptyError
  | BunShellScriptFrontMatterError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | ComposeKeyRejectedError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLoadExpressionError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NoProviderInstalledError
  | NotImplementedError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | ShellExecError
  | ShellScriptOutsideRootError
  | ConfigExpressionError
  | ToolingCompileError
  | ToolingDisabledError
  | ToolingInputError
  | ToolingExecError;

type LegacyLogsAppError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | Lando3LandofileDetected
  | LandofileDialectMixError
  | ManagedFileTransactionError
  | AppIdReservedError
  | LandofileNotFoundError
  | LandofileFormConflictError
  | LandofileParseError
  | LandofileSandboxError
  | LandofileTimeoutError
  | HostApprovalRequiredError
  | LandofileValidationError
  | RouteInputError
  | LandofileIncludeError
  | LandofileLoadError
  | LandofileLockMismatchError
  | LandofileVersionConstraintError
  | NotImplementedError
  | CapabilityError
  | ConfigExpressionError
  | DataTreeOwnershipCapabilityError
  | PublicationUnsupportedError
  | LandoCommandError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | ToolingExecError;

type AdmissionError =
  | import("@lando/sdk/errors").ExecutionPolicyError
  | import("@lando/sdk/errors").ExecutionSessionClosedError;

describe("SDK plan-carrying error channels", () => {
  // When: extract each public channel. Then: require exact member-set equality under tsc.
  test("AppPlanner.plan adds only provider selection to the planner members", () => {
    assertType<
      Equal<
        ErrOf<ReturnType<ServiceOf<typeof AppPlanner>["plan"]>>,
        LegacyAppPlannerChannel | ProviderSelectionError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("BuildOrchestrator.build preserves admission failures", () => {
    assertType<
      Equal<
        ErrOf<ReturnType<ServiceOf<typeof BuildOrchestrator>["build"]>>,
        LegacyBuildChannel | AdmissionError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("BuildOrchestrator.buildApp preserves admission failures", () => {
    assertType<
      Equal<
        ErrOf<ReturnType<ServiceOf<typeof BuildOrchestrator>["buildApp"]>>,
        LegacyBuildAppChannel | AdmissionError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("LandofileService.discover retains its pre-refactor members", () => {
    assertType<Equal<ErrOf<ServiceOf<typeof LandofileService>["discover"]>, LegacyDiscoverChannel>>(true);
    expect(true).toBe(true);
  });

  test("RuntimeProviderRegistry.select retains its pre-refactor members", () => {
    assertType<
      Equal<
        ErrOf<ReturnType<ServiceOf<typeof RuntimeProviderRegistry>["select"]>>,
        NoProviderInstalledError | ProviderConfigError | ProviderUnavailableError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("StartAppError retains its existing members and reports a pending scope refusal", () => {
    assertType<
      Equal<
        StartAppError,
        | AdmissionError
        | LegacyStartAppError
        | import("@lando/sdk/errors").AppIdCollisionError
        | import("@lando/sdk/errors").RouteUrlBindingError
        | import("@lando/sdk/errors").CaError
        | import("@lando/sdk/services").FileSystemError
        | ServiceNotReadyError
        | import("@lando/sdk/errors").ServiceDataVersionError
        | import("@lando/sdk/errors").ServiceDataMigrationError
        | import("@lando/sdk/errors").ServiceRestorePointError
        | DebuggerHostUnavailableError
        | import("@lando/sdk/errors").AppPlacementError
        | import("@lando/sdk/errors").AppResolveError
        | import("@lando/sdk/errors").ManagedFileError
        | ServiceNotFoundError
        | PendingStartScopeError
        | import("@lando/sdk/errors").ServiceParkError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("StopAppError retains its pre-refactor members", () => {
    assertType<
      Equal<
        StopAppError,
        | AdmissionError
        | LegacyStopAppError
        | import("@lando/sdk/errors").AppPlacementError
        | import("@lando/sdk/errors").ProxyError
        | import("@lando/sdk/errors").ProxyApplyError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("InfoAppError retains its pre-refactor members", () => {
    assertType<
      Equal<
        InfoAppError,
        | LegacyInfoAppError
        | import("@lando/sdk/errors").AppPlacementError
        | import("@lando/sdk/errors").AppResolveError
        | import("@lando/sdk/errors").StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("ExecAppError retains its pre-refactor members", () => {
    assertType<
      Equal<
        ExecAppError,
        | AdmissionError
        | LegacyExecAppError
        | import("@lando/sdk/errors").StateStoreError
        | import("@lando/sdk/errors").AppPlacementError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("ToolingError retains its existing members and carries every selected-start failure", () => {
    assertType<Equal<ToolingError, LegacyToolingError | StartAppError>>(true);
    expect(true).toBe(true);
  });

  test("LogsAppError retains its pre-refactor members", () => {
    assertType<
      Equal<
        LogsAppError,
        | LegacyLogsAppError
        | import("@lando/sdk/errors").AppPlacementError
        | import("@lando/sdk/errors").AppResolveError
        | import("@lando/sdk/errors").StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });
});

describe("SDK named error channels", () => {
  test("secret store and interactive shell preserve typed secret failures", () => {
    // Given: the public secret error union and service shapes.
    // When: extract their failure channels. Then: require exact type equality.
    expect(assertType<Equal<ErrOf<ReturnType<SecretStoreShape["get"]>>, SecretStoreError>>(true)).toBe(true);
    expect(
      assertType<Equal<ErrOf<ReturnType<SecretStoreShape["has"]>>, SecretStoreUnavailableError>>(true),
    ).toBe(true);
    expect(
      assertType<Equal<ErrOf<ReturnType<ShellInteractiveSpec["resolveSecret"]>>, SecretStoreError>>(true),
    ).toBe(true);
  });
  // Given: public aliases and independent legacy channels above.
  // When: compare each alias. Then: require exact equality under tsc.
  test("LandofileServiceError retains the discover members", () => {
    expect(assertType<Equal<LandofileServiceError, LegacyDiscoverChannel>>(true)).toBe(true);
  });

  test("UserLandofileError adds only user-landofile constraints", () => {
    expect(
      assertType<
        Equal<
          UserLandofileError,
          LandofileServiceError | LandofileVersionConstraintError | AppIdReservedError
        >
      >(true),
    ).toBe(true);
  });

  test("ProviderSelectionError contains only selection failures", () => {
    expect(
      assertType<
        Equal<
          ProviderSelectionError,
          NoProviderInstalledError | ProviderConfigError | ProviderUnavailableError
        >
      >(true),
    ).toBe(true);
  });

  test("AppPlannerError retains the planner members", () => {
    expect(assertType<Equal<AppPlannerError, LegacyAppPlannerChannel>>(true)).toBe(true);
  });

  test("BuildError composes event, admission, approval, and provider failures", () => {
    expect(
      assertType<
        Equal<
          BuildError,
          AdmissionError | EventError | HostApprovalRequiredError | ProviderSelectionError | ProviderError
        >
      >(true),
    ).toBe(true);
  });

  test("BuildAppError includes build-phase and admission failures", () => {
    expect(
      assertType<
        Equal<
          BuildAppError,
          AdmissionError | EventError | ProviderSelectionError | ProviderError | BuildPhaseFailedError
        >
      >(true),
    ).toBe(true);
  });

  test("AppPlanResolutionError composes the three resolution channels", () => {
    expect(
      assertType<
        Equal<AppPlanResolutionError, UserLandofileError | ProviderSelectionError | AppPlannerError>
      >(true),
    ).toBe(true);
  });
});
