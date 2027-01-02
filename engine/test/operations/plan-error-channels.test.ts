import { describe, expect, test } from "bun:test";
import type { AppPlanResolutionError, RemoteSyncError } from "@lando/sdk/app";
import type {
  AppLockTimeoutError,
  AppPlacementError,
  AppResolveError,
  CapabilityError,
  CommandConfirmationError,
  ConfigExpressionError,
  DataTreeOwnershipCapabilityError,
  DebuggerHostUnavailableError,
  EventError,
  FileSyncSelectionError,
  GlobalAppError,
  GlobalDistConflictError,
  GlobalLandofilePathConflictError,
  GlobalServiceCollisionError,
  GlobalServiceMissingError,
  HealthcheckTargetUnsupportedError,
  HostApprovalRequiredError,
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileParseError,
  LandofileValidationError,
  LandofileWriteValidationError,
  ManagedFileTransactionError,
  NoProviderInstalledError,
  NotImplementedError,
  PluginManifestError,
  ProviderConfigError,
  ProviderUnavailableError,
  PublicationUnsupportedError,
  RouteInputError,
  RouteProviderMismatchError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ServiceNotReadyError,
  StateStoreError,
  ToolingExecError,
  TunnelProviderUnavailableError,
} from "@lando/sdk/errors";
import type {
  AppPlannerError,
  BuildError,
  FileSystemError,
  ProviderError,
  ProviderSelectionError,
  TunnelError,
  UserLandofileError,
} from "@lando/sdk/services";
import type { Effect } from "effect";
import type { AdmissionError } from "../../src/execution/admission.ts";
import type { LoadGlobalPlanError, globalInstall } from "../../src/global-app/catalog.ts";
import type { loadUserLandofile } from "../../src/landofile/app-resolution.ts";
import type { EnsureGlobalServicesError } from "../../src/operations/ensure-global-services.ts";
import type { OrphanTeardownError } from "../../src/operations/orphan-teardown.ts";
import type { RemoteSyncCommandError } from "../../src/operations/remote.ts";
import type { ShareListCommandError } from "../../src/operations/share.ts";
import type { planApp, planResolvedApp } from "../../src/planner/assemble.ts";
import type { PlanningInputUnavailableError } from "../../src/planner/input-availability.ts";
import type { loadLandofileLayers } from "../../src/services/landofile-live.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(value: T): T => value;
type ErrOf<E extends Effect.Effect<unknown, unknown, unknown>> = Effect.Error<E>;
type LandofileRootLoadError = Effect.Error<ReturnType<typeof loadLandofileLayers>>;

// Given: independent member lists for the intended operation contracts.
type ExpectedLoadGlobalPlanError =
  | StateStoreError
  | import("@lando/sdk/errors").AppDataIdentityError
  | GlobalServiceCollisionError
  | PluginManifestError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | AppPlacementError
  | LandofileRootLoadError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError
  | FileSystemError
  | GlobalAppError
  | LandofileParseError
  | LandofileValidationError
  | RouteInputError
  | NoProviderInstalledError
  | NotImplementedError
  | ProviderConfigError
  | PublicationUnsupportedError
  | ProviderUnavailableError;

type LegacyPlanAppChannel =
  | StateStoreError
  | HostApprovalRequiredError
  | import("@lando/sdk/errors").AppDataIdentityError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | LandofileValidationError
  | RouteInputError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | NotImplementedError
  | PublicationUnsupportedError
  | ConfigExpressionError;

type LegacyOrphanTeardownError =
  | AppResolveError
  | ProviderError
  | ProviderUnavailableError
  | ProviderConfigError
  | NoProviderInstalledError
  | AppLockTimeoutError
  | StateStoreError;

type ExpectedGlobalInstallError =
  | Exclude<LandofileRootLoadError, LandofileValidationError>
  | LandofileWriteValidationError
  | ManagedFileTransactionError
  | AppPlacementError
  | GlobalAppError
  | GlobalDistConflictError
  | GlobalLandofilePathConflictError
  | GlobalServiceCollisionError
  | NoProviderInstalledError
  | PluginManifestError
  | ProviderConfigError
  | ProviderUnavailableError;

type ExpectedEnsureGlobalServicesError =
  | AdmissionError
  | import("@lando/sdk/errors").RouteUrlBindingError
  | import("@lando/sdk/errors").AppDataIdentityError
  | import("@lando/sdk/errors").CaError
  | AppResolveError
  | DebuggerHostUnavailableError
  | StateStoreError
  | LandofileWriteValidationError
  | ManagedFileTransactionError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | AppPlacementError
  | LandofileRootLoadError
  | ServiceNotReadyError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError
  | CapabilityError
  | PublicationUnsupportedError
  | EventError
  | FileSystemError
  | GlobalAppError
  | GlobalDistConflictError
  | GlobalLandofilePathConflictError
  | GlobalServiceCollisionError
  | GlobalServiceMissingError
  | LandofileParseError
  | LandofileValidationError
  | RouteInputError
  | NoProviderInstalledError
  | NotImplementedError
  | PluginManifestError
  | ProviderConfigError
  | ProviderError
  | ProviderUnavailableError
  | SecretNotFoundError
  | SecretStoreUnavailableError
  | SecretReferenceInvalidError
  | ToolingExecError;

type LegacyRemoteSyncCommandError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | RemoteSyncError
  | UserLandofileError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderUnavailableError
  | PublicationUnsupportedError;

type LegacyShareListCommandError =
  | import("@lando/sdk/errors").AppDataIdentityError
  | HealthcheckTargetUnsupportedError
  | FileSyncSelectionError
  | RouteProviderMismatchError
  | UserLandofileError
  | CapabilityError
  | DataTreeOwnershipCapabilityError
  | ConfigExpressionError
  | NoProviderInstalledError
  | ProviderConfigError
  | ProviderUnavailableError
  | PublicationUnsupportedError
  | TunnelError
  | TunnelProviderUnavailableError
  | StateStoreError;

describe("Engine plan-carrying error channels", () => {
  test("preserves dialect failures in user loading without adding them to planning", () => {
    // Given
    type DialectError = Lando3LandofileDetected | LandofileDialectMixError;
    // When / Then
    expect(
      assertType<Equal<Extract<ErrOf<ReturnType<typeof loadUserLandofile>>, DialectError>, DialectError>>(
        true,
      ),
    ).toBe(true);
    expect(assertType<Equal<Extract<AppPlannerError, DialectError>, never>>(true)).toBe(true);
  });
  // When: extract each operation channel. Then: require exact member-set equality under tsc.
  test("LoadGlobalPlanError carries shared Landofile compilation and planning failures", () => {
    assertType<Equal<LoadGlobalPlanError, ExpectedLoadGlobalPlanError>>(true);
    assertType<
      Equal<
        LoadGlobalPlanError,
        | AppPlannerError
        | LandofileRootLoadError
        | ProviderSelectionError
        | FileSystemError
        | GlobalAppError
        | AppPlacementError
        | LandofileParseError
        | GlobalServiceCollisionError
        | PluginManifestError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("planApp adds only provider selection to the planner members", () => {
    assertType<Equal<ErrOf<ReturnType<typeof planApp>>, LegacyPlanAppChannel | ProviderSelectionError>>(true);
    // Only a lint narrows its planning inputs, so only the lint-only entry can find one unoffered.
    assertType<
      Equal<ErrOf<ReturnType<typeof planResolvedApp>>, AppPlannerError | PlanningInputUnavailableError>
    >(true);
    expect(true).toBe(true);
  });

  test("OrphanTeardownError retains its pre-refactor members", () => {
    assertType<Equal<OrphanTeardownError, LegacyOrphanTeardownError>>(true);
    assertType<
      Equal<
        OrphanTeardownError,
        AppResolveError | ProviderError | ProviderSelectionError | AppLockTimeoutError | StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("globalInstall carries prepared compilation and publication failures", () => {
    assertType<Equal<ErrOf<ReturnType<typeof globalInstall>>, ExpectedGlobalInstallError>>(true);
    expect(true).toBe(true);
  });

  test("EnsureGlobalServicesError carries global loading, build, and readiness failures", () => {
    assertType<Equal<EnsureGlobalServicesError, ExpectedEnsureGlobalServicesError>>(true);
    assertType<
      Equal<
        EnsureGlobalServicesError,
        | import("@lando/sdk/errors").RouteUrlBindingError
        | import("@lando/sdk/errors").CaError
        | DebuggerHostUnavailableError
        | ServiceNotReadyError
        | LoadGlobalPlanError
        | BuildError
        | GlobalDistConflictError
        | GlobalLandofilePathConflictError
        | GlobalServiceCollisionError
        | GlobalServiceMissingError
        | PluginManifestError
        | SecretNotFoundError
        | SecretStoreUnavailableError
        | SecretReferenceInvalidError
        | ToolingExecError
        | Effect.Error<ReturnType<typeof globalInstall>>
        | AppResolveError
        | StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("Remote sync retains its errors and reports identity mismatches and missing consent", () => {
    assertType<
      Equal<
        RemoteSyncCommandError,
        LegacyRemoteSyncCommandError | AppResolveError | CommandConfirmationError | StateStoreError
      >
    >(true);
    assertType<
      Equal<
        RemoteSyncCommandError,
        | RemoteSyncError
        | AppPlanResolutionError
        | AppResolveError
        | CommandConfirmationError
        | StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });

  test("ShareListCommandError retains its pre-refactor members", () => {
    assertType<Equal<ShareListCommandError, LegacyShareListCommandError>>(true);
    assertType<
      Equal<
        ShareListCommandError,
        AppPlanResolutionError | TunnelError | TunnelProviderUnavailableError | StateStoreError
      >
    >(true);
    expect(true).toBe(true);
  });
});
