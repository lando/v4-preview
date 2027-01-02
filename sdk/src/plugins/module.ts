import type { Effect, Layer } from "effect";
import type {
  AppliedStateVersionError,
  ProviderCapabilityError,
  ProviderInternalError,
  ProviderUnavailableError,
  ProxyError,
  SshError,
  StateStoreError,
} from "../errors/index.ts";
import type { SecretStoreUnavailableError } from "../errors/secret.ts";
import type { RendererContribution } from "../renderer/index.ts";
import type { HostChangeReceipt } from "../schema/host-change.ts";
import type { HostUninstallOutcome, HostUninstallStep } from "../schema/host-maintenance.ts";
import type {
  AbsolutePath,
  AppId,
  AppliedAppPlan,
  AppliedStateInventory,
  HostPlatform,
  PluginManifest,
  ProviderCapabilities,
  ProviderId,
  PurgeEngineClaim,
  PurgeForgottenEngine,
  PurgeProofFailure,
  ResourceOwnership,
  ServiceConfig,
} from "../schema/index.ts";
import type {
  DoctorAppIdentity,
  DoctorExecutableLocation,
  DoctorResourceInspection,
  DoctorResourceNameQuery,
  PluginDoctorReport,
} from "../schema/plugin-doctor.ts";
import type { ConfigTranslatorShape } from "../services/config-translator.ts";
import type { ContainerHelperAssets } from "../services/host-assets.ts";
import type { HostChangeStepRunner } from "../services/host-change.ts";
import type {
  AppFeatureDefinition,
  CertificateAuthority,
  Downloader,
  FileSyncEngine,
  FileSystem,
  GlobalAppService,
  PathsService,
  ProcessRunner,
  ProviderError,
  PruneAppliedPlanOutcome,
  PruneAppliedPlanTarget,
  RouterService,
  RuntimeProviderRegistry,
  RuntimeProviderShape,
  SecretStore,
  ServiceFeatureDefinition,
  ServiceType,
  SshService,
} from "../services/index.ts";
import type { AppPlanSanitizer } from "../services/plan-sanitizer.ts";
import type { TemplateEngine } from "../template/index.ts";
import type { ExecutableCommandLoader } from "./command.ts";
import type { LandoPluginContext, PluginStateStore } from "./index.ts";
import type { SnapshotParticipant } from "./snapshot-participant.ts";

export type RuntimeProviderFactoryRequirements =
  | PathsService
  | Downloader
  | ContainerHelperAssets
  | AppPlanSanitizer;

/** One engine a data root recorded resources on, as a purge hook sees it. */
export type ProviderPurgeClaim = PurgeEngineClaim;
/** An engine whose records purge dropped under an explicit `--forget-engine`. */
export type ProviderPurgeForgottenEngine = PurgeForgottenEngine;

export type ProviderPurgeResult = {
  readonly proofFailure?: PurgeProofFailure;
  readonly endpoint: string;
  readonly removed: readonly string[];
  readonly retained: readonly string[];
  readonly failed: readonly string[];
  readonly outsideScope: number;
  readonly forgotten?: readonly ProviderPurgeForgottenEngine[];
};

/**
 * A record that names no engine: an applied plan written without an identity, or an ownership group
 * without one. No waiver can cover it, so a purge may not drop it.
 */
export type ProviderPurgeUnattributableRecord = {
  readonly kind: "applied-plan" | "inventory";
  readonly appRoots: readonly string[];
  readonly resources: number;
};

export type ProviderPurgePreflight = {
  /** Unreadable slots do not prove ownership; sweep only independently identified resources. */
  readonly unreadableAppliedState?: readonly string[];
  /**
   * Engines this installation recorded that the connected engine cannot account for. Listed, never
   * swept: their silence is not proof the resources are gone.
   */
  readonly unverifiedClaims?: readonly ProviderPurgeClaim[];
  /** Records no engine can be attributed to; `--forget-engine` cannot waive them. */
  readonly unattributableRecords?: readonly ProviderPurgeUnattributableRecord[];
} & (
  | {
      readonly kind: "skipped";
      readonly proofFailure?: PurgeProofFailure;
      readonly endpoint: string;
      readonly reason: string;
      /**
       * The endpoint answered an identity probe although it could not list its resources. The
       * engine is reachable, so the reason names a retry rather than a fingerprint match.
       */
      readonly probeAnswered?: boolean;
      /** Present when recorded engines can still be forgotten without reaching one. */
      readonly sweep?: () => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>;
    }
  | {
      readonly kind: "reachable";
      readonly endpoint: string;
      readonly counts: Readonly<Record<"container" | "network" | "volume" | "image", number>>;
      readonly apps: readonly { readonly appId: string; readonly appRoot: string }[];
      readonly syncPresent: boolean;
      readonly sweep: () => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>;
    }
);

export type ProviderPurgeHook = (input: {
  readonly platform: HostPlatform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dataRoot: string;
  readonly buildStore: string;
  /** Claim ids the user explicitly waived; purge forgets their records and removes nothing there. */
  readonly forgetEngines?: readonly string[];
  /**
   * The verified VM this installation created is removed whole. Read and validate recorded
   * ownership so unreadable records still block purge, but do not list or sweep resources inside it.
   */
  readonly skipLiveResources?: boolean;
}) => Effect.Effect<ProviderPurgePreflight | undefined, ProviderUnavailableError | ProviderInternalError>;

export interface RuntimeProviderContribution {
  readonly purge?: ProviderPurgeHook;
  /**
   * Strict host-wide inventory. With `scope`, a provider may read only that app's records; the result
   * must still hold every record of that app and every unreadable entry that protects it.
   */
  readonly appliedStateInventory: (
    ctx: LandoPluginContext,
    scope?: { readonly appId: AppId },
  ) => Effect.Effect<
    AppliedStateInventory,
    ProviderUnavailableError | AppliedStateVersionError,
    PathsService
  >;
  /** Filesystem-only targeted read. Returns undefined only when the app has no record. */
  readonly readAppliedPlanStrict: (
    ctx: LandoPluginContext,
    appId: AppId,
  ) => Effect.Effect<
    AppliedAppPlan | undefined,
    ProviderUnavailableError | AppliedStateVersionError,
    PathsService
  >;
  /** Prune one stale applied-plan record when its stored id and app root both match `target`. */
  readonly pruneAppliedPlan?: (
    ctx: LandoPluginContext,
    target: PruneAppliedPlanTarget,
  ) => Effect.Effect<PruneAppliedPlanOutcome, ProviderError | StateStoreError>;
  readonly id: ProviderId;
  readonly declaredCapabilities?: (platform: HostPlatform, arch?: string) => ProviderCapabilities;
  readonly resourceOwnership?: (
    ctx: LandoPluginContext,
    root: AbsolutePath,
  ) => Effect.Effect<ResourceOwnership | undefined, ProviderUnavailableError>;
  readonly make: (
    ctx: LandoPluginContext,
  ) => Effect.Effect<
    RuntimeProviderShape,
    ProviderUnavailableError | ProviderCapabilityError,
    RuntimeProviderFactoryRequirements
  >;
}

export interface HostMaintenanceContribution {
  readonly id: string;
  readonly teardown?: (input: {
    readonly paths: HostRuntimePaths;
    readonly platform: HostPlatform;
    readonly stateStore: PluginStateStore;
  }) => Effect.Effect<HostTeardownResult, never>;
  readonly uninstall?: {
    /**
     * Local plan step ids for receipt-independent undos. Lando accepts them as
     * `<unscoped-plugin-name>:<step-id>` even when planning returns no such step.
     */
    readonly undoSteps?: ReadonlyArray<string>;
    /** Reads only: do not create files, acquire locks, or migrate plugin state. */
    readonly plan: (input: HostUninstallInput) => Effect.Effect<ReadonlyArray<HostUninstallStep>, never>;
    /** Read-only discovery of paths purge must not remove or traverse recursively. */
    readonly protectedPaths?: (
      input: HostUninstallInput,
    ) => Effect.Effect<
      | { readonly _tag: "paths"; readonly paths: readonly string[] }
      | { readonly _tag: "unresolved"; readonly message: string; readonly remediation: string },
      never
    >;
    readonly execute: (
      input: HostUninstallInput & {
        readonly step: HostUninstallStep;
        /**
         * Runs the steps `step.change` declared, privileged ones through the uninstall's one
         * administrator session. Absent when the step declared no change.
         */
        readonly run?: HostChangeStepRunner;
      },
    ) => Effect.Effect<HostUninstallOutcome, never>;
  };
}

export interface HostUninstallInput {
  readonly platform: HostPlatform;
  readonly userDataRoot: string;
  /** The host changes setup recorded for this maintainer's plugin. */
  readonly receipts: ReadonlyArray<HostChangeReceipt>;
  /** The same plugin namespace as teardown; use only read operations in plan and protectedPaths. */
  readonly stateStore: PluginStateStore;
}

export interface HostRuntimePaths {
  readonly runtimeBinDir: string;
  readonly runtimeRunDir: string;
  readonly runtimeStorageDir: string;
  readonly runtimeConfigDir: string;
  readonly providerSocketPath: string;
  readonly providerPidPath: string;
}

export type HostTeardownResult =
  /** Nothing the plugin owns was running. */
  | { readonly state: "idle" }
  /** The plugin's process has exited. A process that was only asked to stop is still `running`. */
  | { readonly state: "stopped"; readonly pid?: number }
  /** `executable` names the process for the user, because its PID may be unknown. */
  | { readonly state: "running"; readonly executable: string; readonly pid?: number };

/**
 * Bounded name/label inspector over the selected provider. Core runs each
 * query under a deadline and never lets it fail; the provider is contacted
 * only when `inspect` is called.
 */
export interface DoctorResourceInspector {
  readonly inspect: (query: DoctorResourceNameQuery) => Effect.Effect<DoctorResourceInspection, never>;
}

/**
 * Filesystem/PATH-only executable locator. It never executes a candidate and
 * never reads candidate contents or user/Lando state.
 */
export interface DoctorExecutableLocator {
  readonly locate: (name: string) => Effect.Effect<DoctorExecutableLocation, never>;
}

export interface PluginDoctorCheckInput {
  /** Selected provider id; the check decides whether it may contact the daemon. */
  readonly providerId: string;
  readonly platform: HostPlatform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataRoot: string | undefined;
  readonly binDir: string | undefined;
  readonly stateDir: string | undefined;
  /** Whether installation policy allows a host router port helper. Defaults to true. */
  readonly routerPortHelper?: boolean;
  /** Present only when doctor runs inside a loadable app. */
  readonly app?: DoctorAppIdentity | undefined;
  readonly resources?: DoctorResourceInspector | undefined;
  readonly executables?: DoctorExecutableLocator | undefined;
}

export interface PluginDoctorCheckContribution {
  readonly id: string;
  readonly relevant?: (capabilities: ProviderCapabilities) => boolean;
  readonly run: (input: PluginDoctorCheckInput) => Effect.Effect<ReadonlyArray<PluginDoctorReport>, never>;
}

export type { PluginDoctorReport } from "../schema/plugin-doctor.ts";

/**
 * Lazy `ConfigTranslator` factory. Plugins wrap a dynamic import so the
 * translator implementation loads only for an explicit conversion request;
 * the loader closes over any injected SDK ports such as `RecipeDecomposer`.
 */
export type ConfigTranslatorLoader = () => Promise<ConfigTranslatorShape>;

export type FileSyncEngineContributionLayer = Layer.Layer<
  FileSyncEngine,
  unknown,
  PathsService | Downloader | ProcessRunner
>;
export interface FileSyncEngineContribution {
  readonly make: (ctx: LandoPluginContext) => FileSyncEngineContributionLayer;
}
export type CertificateAuthorityContributionLayer = Layer.Layer<
  CertificateAuthority,
  unknown,
  PathsService | Downloader | ProcessRunner
>;
export interface CertificateAuthorityContribution {
  readonly make: (ctx: LandoPluginContext) => CertificateAuthorityContributionLayer;
}
export type RouterServiceContributionLayer = Layer.Layer<
  RouterService,
  ProxyError,
  CertificateAuthority | FileSystem | GlobalAppService | PathsService
>;
export interface RouterServiceContribution {
  readonly make: (ctx: LandoPluginContext) => RouterServiceContributionLayer;
}
export type SshServiceContributionLayer = Layer.Layer<
  SshService,
  SshError,
  FileSystem | GlobalAppService | PathsService | RuntimeProviderRegistry
>;
export type SecretStoreContributionLayer = Layer.Layer<
  SecretStore,
  SecretStoreUnavailableError,
  ProcessRunner | PathsService | FileSystem
>;
export type GlobalServiceContributionEffect = Effect.Effect<ServiceConfig, unknown, never>;
export type LoggerContributionLayer = Layer.Layer<never, unknown, unknown>;

export interface LandoPluginModule {
  readonly name: string;
  readonly manifest: PluginManifest;
  readonly layer?: Layer.Layer<never, unknown, unknown>;
  readonly runtimeProviders?: ReadonlyMap<ProviderId, RuntimeProviderContribution>;
  readonly renderers?: ReadonlyMap<string, RendererContribution>;
  readonly commands?: ReadonlyMap<string, ExecutableCommandLoader>;
  readonly snapshotParticipants?: ReadonlyMap<string, () => Promise<SnapshotParticipant>>;
  readonly configTranslators?: ReadonlyMap<string, ConfigTranslatorLoader>;
  readonly fileSyncEngines?: ReadonlyMap<string, FileSyncEngineContribution>;
  readonly certificateAuthorities?: ReadonlyMap<string, CertificateAuthorityContribution>;
  readonly templateEngines?: ReadonlyMap<string, TemplateEngine>;
  readonly routerServices?: ReadonlyMap<string, RouterServiceContribution>;
  readonly sshServices?: ReadonlyMap<string, SshServiceContributionLayer>;
  readonly secretStores?: ReadonlyMap<string, SecretStoreContributionLayer>;
  readonly globalServices?: ReadonlyMap<string, GlobalServiceContributionEffect>;
  readonly serviceTypes?: ReadonlyMap<string, ServiceType>;
  readonly serviceFeatures?: ReadonlyMap<string, ServiceFeatureDefinition>;
  readonly appFeatures?: ReadonlyMap<string, AppFeatureDefinition>;
  readonly loggers?: ReadonlyMap<string, LoggerContributionLayer>;
  readonly subscriberFactoryLoaders?: ReadonlyMap<string, () => Promise<unknown>>;
  readonly hostMaintainers?: ReadonlyArray<HostMaintenanceContribution>;
  readonly doctorChecks?: ReadonlyArray<PluginDoctorCheckContribution>;
}

export const definePlugin = (module: LandoPluginModule): LandoPluginModule => module;
