import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  type CachedPlanResolver,
  assembleContainerRuntimeProvider,
  makeAppliedPlanServiceList,
} from "@lando/container-runtime/container-provider";
import { preflightDataRootPurgeRecords } from "@lando/container-runtime/data-root-purge";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
  ProviderErrorContext,
} from "@lando/container-runtime/engine-api";
import { buildImagePullRequest, parseImagePullFrame } from "@lando/container-runtime/image-pull";
import type { ResolveContainerHelper } from "@lando/container-runtime/log-source-binding";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { makePodmanApiClient as makeRuntimePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import {
  type BringUpOptions,
  podmanVolumeCreationLabels,
  scratchLabelsForPlan,
} from "@lando/container-runtime/podman/bring-up";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import { parseContainerEventPayloads } from "@lando/container-runtime/podman/container-events";
import type { MachineSshBridgeHost } from "@lando/container-runtime/podman/machine-ssh-bridge";
import { makeMachineSshBridge } from "@lando/container-runtime/podman/machine-ssh-bridge";
import { prepareManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import {
  MINIMUM_PODMAN_VERSION,
  podmanVersionMeetsFloor,
} from "@lando/container-runtime/podman/version-floor";
import {
  buildLandoVolumeFilters,
  buildVolumePruneRequest,
  parseVolumePruneResult,
  volumeMatchesFilters,
} from "@lando/container-runtime/podman/volume-prune";
import {
  makeResourceOwnershipStore,
  noPlanErrorFactory,
  providerHostInputs,
} from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import { runtimeDiagnosticContext, withApiReason } from "@lando/container-runtime/redact";
import { inspectPodmanSnapshot } from "@lando/container-runtime/snapshot-images";
import { runtimeLayoutPaths } from "@lando/paths";
import {
  type AppliedStateVersionError,
  ProviderUnavailableError,
  ServiceExecError,
  type StateStoreError,
} from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import { type HostTeardownResult, type PluginStateStore, definePlugin } from "@lando/sdk/plugins";
import type { RetryPolicy } from "@lando/sdk/probe";
import {
  type AppPlanBase,
  type HostPlatform,
  PluginManifest,
  ProviderId,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import {
  type CommandSpec,
  Downloader,
  type ExecTarget,
  PathsService,
  ProcessRunner,
  RuntimeNetworkSettings,
  RuntimeProvider,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { type Context, Effect, Layer, Schema, Stream } from "effect";
import packageJson from "../package.json";
import {
  appliedStateInspectError,
  inspectAppliedPlan,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
import { declaredProviderLandoCapabilities } from "./capabilities.ts";
import type { CatatonitPackage } from "./catatonit-pins.ts";
import { type DelegatedScopeHost, systemDelegatedScopeHost } from "./delegated-scope.ts";
import { managedConmonPath, reapLingeringExecConmons } from "./exec-conmon.ts";
import { makeProviderHostMaintainer } from "./host-maintainer.ts";
import { makeWindowsHostProxyBridge } from "./host-proxy-bridge.ts";
import { rejectIntelMacHost } from "./host-support.ts";
import type { RuntimeGenerationStore } from "./linux-runtime-generation.ts";
import { type MachineNetworkSync, makeMachineNetworkSync } from "./machine-network.ts";
import {
  makeManagedRuntimeEnsure,
  resolveManagedProviderCapabilities,
  resolveManagedRuntimeControls,
} from "./managed-capabilities.ts";
import { makeManagedRuntimeCgroupCheck } from "./managed-runtime-cgroup-check.ts";
import { makeManagedRuntimeCurrentCheck } from "./managed-runtime-current-check.ts";
import { makeManagedRuntimeDirCheck } from "./managed-runtime-dir-check.ts";
import { managedRuntimePodmanArgv0 } from "./managed-runtime-service.ts";
import { makeManagedRuntimeSocketPathCheck } from "./managed-runtime-socket-path.ts";
import { makeManagedSetupOperations } from "./managed-setup-bridge.ts";
import { makePluginArtifactDownload, makePluginRuntimeState } from "./plugin-runtime.ts";
import { type PodmanServiceRunner, makeSystemPodmanServiceRunner } from "./podman-service-runner.ts";
import type { LinuxHostRelease } from "./prerequisite-provision.ts";
import { makePrivateStorageMembers } from "./private-placement.ts";
import {
  LANDO_CTX,
  LANDO_CTX_BASE,
  managedSilentRemediation,
  providerContextForEnv,
} from "./provider-context.ts";
import { providerStatus } from "./provider-status.ts";
import { type RootlessProbes, makeSystemRootlessProbes } from "./rootless-preflight.ts";
import type { ArtifactDownload } from "./runtime-bundle.ts";
import { type RuntimeNetwork, configuredProxyEnv, makeDigestKey } from "./runtime-network.ts";
import type { RuntimeShutdownStore } from "./runtime-shutdown.ts";
import { teardownManagedRuntime } from "./runtime-shutdown-teardown.ts";
import type { RuntimeServiceStatus } from "./runtime-status.ts";
import {
  MANAGED_MACHINE_NAME,
  type PodmanCommandRunner,
  type PodmanMachineRunner,
  type RuntimeBundleDownloader,
  makeSystemPodmanMachineRunner,
} from "./setup.ts";
import { getContainerDiedEvents } from "./standalone-ops.ts";
import {
  isManagedNftMissingMessage,
  makeLandoStartFailureRemediation,
  startFailureRemediation,
} from "./start-remediation.ts";
import { type UserManagerHost, makeSystemUserManagerHost, resolveProcessUserName } from "./user-manager.ts";
import { makeWindowsFileSyncOps } from "./windows-file-sync-ops.ts";
import { makeWindowsPublishedLifecycle } from "./windows-published-lifecycle.ts";
import { windowsStdinExec, windowsStdinExecStream } from "./windows-stdin-exec.ts";
import { makeWslMountPropagationCheck } from "./wsl-mount-propagation.ts";

export type { PodmanApiClient } from "@lando/container-runtime/engine-api";
export {
  appliedPlanPath,
  appliedPlansDir,
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
export { buildImagePullRequest, parseContainerEventPayloads, parseImagePullFrame, withApiReason };
export type PodmanHttpRequest = EngineHttpRequest;
export type PodmanHttpResponse = EngineHttpResponse;
export type { ImagePullFrame, PullImageDeps, PulledImage } from "@lando/container-runtime/image-pull";
export type { BringDownOptions } from "@lando/container-runtime/podman/bring-down";
export type { BringUpOptions, StartFailureRemediation } from "@lando/container-runtime/podman/bring-up";
export type { ContainerDiedEventsOptions } from "@lando/container-runtime/podman/container-events";
export type { ExecOptions } from "@lando/container-runtime/podman/exec";
export type { InspectOptions } from "@lando/container-runtime/podman/inspect";
export type { LogsOptions } from "@lando/container-runtime/podman/logs";
export type { PodmanVersionNumbers } from "@lando/container-runtime/podman/version-floor";
export { parsePodmanVersionNumbers } from "@lando/container-runtime/podman/version-floor";
export type {
  LandoVolumeFilterOptions,
  PrunedVolume,
  VolumeFilterMap,
  VolumePruneError,
  VolumePruneOptions,
  VolumePruneParse,
  VolumePruneReport,
} from "@lando/container-runtime/podman/volume-prune";
export type {
  ServiceLifecycleAction,
  ServiceLifecycleOptions,
} from "@lando/container-runtime/service-lifecycle";
export type { WaitForExitOptions } from "@lando/container-runtime/wait-for-exit";
export {
  decodeProviderCapabilities,
  introspectProviderCapabilities,
  linuxMvpCapabilities,
  macosMvpCapabilities,
  mvpProviderCapabilities,
  providerLandoCapabilitiesForPlatform,
} from "./capabilities.ts";
export type { EnsureRuntimeDeps } from "./ensure-runtime.ts";
export { ensureRuntime } from "./ensure-runtime.ts";
export type {
  MachineTrustDecision,
  MachineTrustInput,
  RecordedMachineOwnership,
} from "./machine-trust.ts";
export {
  IMPORT_NATIVE_CA_FLAG,
  buildManagedMachineInitArgs,
  buildManagedMachineTrustSyncArgs,
  resolveMachineTrustImport,
  windowsHyperVPrepRemediation,
} from "./machine-trust.ts";
export { buildManagedRuntimeServiceArgs } from "./managed-runtime-service.ts";
export type { EnsureManagedNftOptions, NftManifest } from "./nft-provision.ts";
export {
  NFT_MANIFEST,
  NFT_TOOL_VERSION,
  ensureManagedNft,
  hasUsableManagedNft,
  managedNftBinPath,
} from "./nft-provision.ts";
export { makePluginArtifactDownload } from "./plugin-runtime.ts";
export type { PodmanServiceRunner, PodmanServiceSpec } from "./podman-service-runner.ts";
export {
  RuntimeLaunchError,
  buildPodmanServiceArgs,
  makeSystemPodmanServiceRunner,
} from "./podman-service-runner.ts";
export { PREREQUISITE_APPLY_ORDER, PREREQUISITE_CHANGES } from "./prerequisite-changes.ts";
export type { LinuxHostRelease } from "./prerequisite-provision.ts";
export {
  parseLinuxHostRelease,
  planPrerequisiteHostChanges,
  readLinuxHostRelease,
} from "./prerequisite-provision.ts";
export type {
  RootlessPrerequisite,
  RootlessProbeResults,
  RootlessProbes,
} from "./rootless-preflight.ts";
export {
  RootlessPrerequisiteError,
  classifyRootlessFailure,
  makeSystemRootlessProbes,
} from "./rootless-preflight.ts";
export type {
  ArtifactDownload,
  ArtifactDownloadRequest,
  ArtifactDownloadResult,
  DefaultRuntimeBundleDownloaderOptions,
  OverrideRuntimeBundleManifest,
  RuntimeBundleDownloaderOptions,
  RuntimeBundleEntry,
  RuntimeBundleManifest,
} from "./runtime-bundle.ts";
export {
  ProviderBundleChecksumError,
  RUNTIME_BUNDLE_MANIFEST,
  RUNTIME_BUNDLE_MANIFEST_ENV,
  makeDefaultRuntimeBundleDownloader,
  makeRuntimeBundleDownloader,
  resolveRuntimeBundleEntry,
  runtimeBundleCachePath,
} from "./runtime-bundle.ts";
export type { RuntimeServiceStatus, RuntimeStatusDeps } from "./runtime-status.ts";
export { probeRuntimeServiceStatus, teardownRuntimeService } from "./runtime-status.ts";
export type {
  PodmanCommandRunner,
  PodmanMachineRunner,
  PodmanMachineStatus,
  PodmanVersionSource,
  RuntimeBundle,
  RuntimeBundleDownloader,
  RuntimeSetupPhase,
  RuntimeSetupProgress,
  SetupOptions,
  SetupResult,
} from "./setup.ts";
export {
  IntelMacUnsupportedError,
  MANAGED_MACHINE_NAME,
  PodmanMachinePrerequisiteError,
  PodmanNotInstalledError,
  PodmanSocketUnreachableError,
  PodmanVersionUnsupportedError,
  WindowsMachineOsUnsupportedError,
  WindowsMachinePrerequisiteError,
  ensureMacOSPodmanMachine,
  ensureWindowsPodmanMachine,
  isIntelMacHost,
  makeSystemPodmanCommandRunner,
  makeSystemPodmanMachineRunner,
  providerStatePath,
  setupProviderLando,
  stopMacOSPodmanMachine,
  stopWindowsPodmanMachine,
  teardownMacOSPodmanMachine,
  teardownWindowsPodmanMachine,
  upgradeMacOSPodmanMachine,
  upgradeWindowsPodmanMachine,
} from "./setup.ts";
export type { SmokeOperation, SmokeProbeDeps } from "./smoke-probe.ts";
export {
  DEFAULT_BASE_IMAGE,
  ProviderLandoSmokeError,
  runBuildSmokeProbe,
  runContainerSmokeProbe,
  runHealthSmokeProbe,
  runSmokeReadinessProbe,
} from "./smoke-probe.ts";
export {
  bringDown,
  bringUp,
  exec,
  execStream,
  getContainerDiedEvents,
  inspect,
  logs,
  makePodmanApiClient,
  postServiceLifecycle,
  pruneVolumes,
  pullImage,
  waitForExit,
} from "./standalone-ops.ts";
export { prepareWindowsDockerCli } from "./windows-docker-cli.ts";
export {
  type PreparedWindowsSyncTargets,
  type WindowsSyncTargetOperations,
  makeWindowsSyncTargetOperations,
  prepareWindowsSyncTargets,
  windowsSyncPermissionsForUser,
} from "./windows-sync-targets.ts";
export type {
  RootMountPropagation,
  WslMountPropagationReaders,
} from "./wsl-mount-propagation.ts";
export {
  makeWslMountPropagationCheck,
  parseRootMountPropagation,
} from "./wsl-mount-propagation.ts";
export {
  MINIMUM_PODMAN_VERSION,
  buildLandoVolumeFilters,
  buildVolumePruneRequest,
  composeKnobsForDialect,
  isManagedNftMissingMessage,
  parseVolumePruneResult,
  podmanVersionMeetsFloor,
  scratchLabelsForPlan,
  startFailureRemediation,
  volumeMatchesFilters,
};

export const PLUGIN_NAME = "@lando/provider-lando" as const;
const WINDOWS_MANAGED_MACHINE_PIPE = "\\\\.\\pipe\\podman-lando";

const makeNoPlanError = noPlanErrorFactory({
  providerId: LANDO_CTX.providerId,
  implementer: "The provider",
  remediation:
    "Run `lando start` (or `lando app:start`) to start the app, then retry. Alternatively, pass an AppPlanBase directly via `target.plan`.",
});

const reapPlanExecConmons = (runtimeBinDir: string | undefined, plan: AppPlanBase): Effect.Effect<number> =>
  runtimeBinDir === undefined
    ? Effect.succeed(0)
    : reapLingeringExecConmons({
        conmonPath: managedConmonPath(runtimeBinDir),
        names: new Set(
          Object.values(plan.services).map((service) => serviceContainerName(plan, service.name)),
        ),
      });

const readFreshPlanForTeardown = Effect.fnUntraced(function* (input: {
  readonly providerId: ProviderId;
  readonly state?: PluginStateStore;
  readonly target: Parameters<RuntimeProviderShape["bringDown"]>[0];
  readonly requireReceipt: boolean;
  readonly resolveCachedPlan: CachedPlanResolver;
}): Effect.fn.Return<AppPlanBase | undefined, ProviderUnavailableError | AppliedStateVersionError> {
  const { providerId, state, target, requireReceipt, resolveCachedPlan } = input;
  if (state === undefined) {
    if (!requireReceipt) return yield* resolveCachedPlan(target.app);
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId,
        operation: "quiesceForFileSync",
        message: "Durable applied app state is unavailable; running writers cannot be verified.",
        remediation: "Recover the applied provider state before stopping an app with file sync.",
      }),
    );
  }
  const prior = yield* inspectAppliedPlan(state, target.app);
  if (prior.status === "unreadable" || prior.status === "newer-version")
    return yield* Effect.fail(
      appliedStateInspectError({
        providerId,
        layout: "per-app",
        read: prior,
        appId: target.app,
      }),
    );
  if (requireReceipt && prior.status === "missing") {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId,
        operation: "applied-state.teardown",
        message: "The applied app plan cannot be verified before teardown.",
        remediation: "Recover the saved applied plan and retry without changing app volumes.",
      }),
    );
  }
  if (prior.status === "missing") return undefined;
  if (target.plan !== undefined && prior.plan.root !== target.plan.root) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId,
        operation: "applied-state.teardown",
        message: "The saved applied app plan belongs to a different app root.",
        remediation: "Inspect the applied plan and retry from the original app directory.",
      }),
    );
  }
  return prior.plan;
});

export interface ProviderLayerOptions {
  readonly machineSshBridgeHost?: MachineSshBridgeHost;
  readonly podmanApi?: PodmanApiClient;
  readonly processRunner?: Context.Service.Shape<typeof ProcessRunner>;
  readonly podmanCommand?: PodmanCommandRunner;
  readonly podmanMachine?: PodmanMachineRunner;
  readonly platform: HostPlatform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runtimeBundleDownloader?: RuntimeBundleDownloader;
  readonly artifactDownload?: ArtifactDownload;
  readonly nftCacheDir?: string;
  readonly _catatonitPackage?: CatatonitPackage;
  readonly stateDir?: string;
  readonly appliedPlanState?: PluginStateStore;
  readonly appliedPlanStateDir?: string;
  readonly runtimeBinDir?: string;
  readonly runtimeRunDir?: string;
  readonly runtimeStorageDir?: string;
  readonly runtimeConfigDir?: string;
  readonly socketPath?: string;
  readonly providerSocketPath?: string;
  readonly providerPidPath?: string;
  readonly podmanApiFactory?: (socketPath: string) => PodmanApiClient;
  readonly podmanService?: PodmanServiceRunner;
  readonly rootlessProbes?: RootlessProbes;
  readonly userManagerHost?: UserManagerHost;
  /**
   * Host view for launching the managed Linux service in a delegated systemd user scope and for
   * declaring `deploy.resources`. Omitted: the service launches undelegated and the knob is withheld.
   */
  readonly delegatedScopeHost?: DelegatedScopeHost;
  readonly linuxHostRelease?: LinuxHostRelease;
  readonly readinessPolicy?: RetryPolicy;
  readonly smokeRetryPolicy?: RetryPolicy;
  readonly eventService?: BringUpOptions["eventService"];
  readonly logFileAccess?: LogFileAccess;
  readonly locateContainerHelper?: ResolveContainerHelper;
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly runtimeLock?: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  /** Lando user-data root; file-mode bind copies live beneath it. */
  readonly userDataRoot?: string;
  readonly runtimeGenerationStore?: RuntimeGenerationStore;
  readonly runtimeShutdownStore?: RuntimeShutdownStore;
  readonly runtimeNetwork?: RuntimeNetwork;
  readonly machineNetwork?: MachineNetworkSync;
  readonly sanitizeAppliedPlan: (plan: AppPlanBase) => AppPlanBase;
}

interface RuntimeProviderServiceControls {
  readonly getRuntimeServiceStatus: Effect.Effect<RuntimeServiceStatus>;
  readonly teardownRuntimeService: Effect.Effect<HostTeardownResult>;
}

type RuntimeProviderWithServiceControls = RuntimeProviderShape & RuntimeProviderServiceControls;
type RuntimeProviderWithContainerEvents = RuntimeProviderWithServiceControls & {
  readonly getContainerDiedEvents: ReturnType<typeof getContainerDiedEvents>;
};

const managedPodmanBin = ({
  runtimeBinDir,
  platform,
}: Pick<ProviderLayerOptions, "runtimeBinDir" | "platform">): string =>
  runtimeBinDir === undefined ? "podman" : managedRuntimePodmanArgv0(runtimeBinDir, platform);

export const makeRuntimeProvider = Effect.fnUntraced(function* (options: ProviderLayerOptions) {
  const ctx = yield* runtimeDiagnosticContext({
    ...LANDO_CTX_BASE,
    // A given socket belongs to a Podman the user runs, which gets the general advice.
    ...(options.socketPath === undefined
      ? {
          silentRemediation: managedSilentRemediation({
            platform: options.platform,
            podmanBin: managedPodmanBin(options),
            machineName: MANAGED_MACHINE_NAME,
          }),
        }
      : {}),
    env: { ...(options.env ?? process.env) },
  });
  return yield* makeRuntimeProviderWithContext(options, ctx);
});

const makeRuntimeProviderWithContext = (options: ProviderLayerOptions, LANDO_CTX: ProviderErrorContext) => {
  const providerId = ProviderId.make("lando");
  const platform = options.platform;
  const effectiveEnv = options.env ?? process.env;
  const configuredProxy = options.runtimeNetwork?.settings.proxy;
  // The managed service gets the configured proxy here, in its environment, and nowhere else.
  const runtimeEnv =
    configuredProxy === undefined
      ? effectiveEnv
      : { ...effectiveEnv, ...configuredProxyEnv(configuredProxy) };
  const family = hostPlatformFamily(platform);
  const externalSocketPath = options.socketPath;
  const managedSocketPath =
    options.providerSocketPath === undefined
      ? undefined
      : family === "win32"
        ? WINDOWS_MANAGED_MACHINE_PIPE
        : options.providerSocketPath;
  const socketPath = externalSocketPath ?? managedSocketPath;
  const podmanApi =
    options.podmanApi ??
    (socketPath === undefined
      ? undefined
      : options.podmanApiFactory === undefined
        ? makeRuntimePodmanApiClient(socketPath, LANDO_CTX)
        : options.podmanApiFactory(socketPath));
  const stateDir = options.stateDir;
  const runtimeBinDir = options.runtimeBinDir;
  const shouldManageRuntime = externalSocketPath === undefined && managedSocketPath !== undefined;
  const ensureSocketPath = shouldManageRuntime ? managedSocketPath : undefined;
  const arch = options.arch ?? process.arch;
  const podmanBin = managedPodmanBin(options);
  const serviceRunner =
    options.podmanService ??
    makeSystemPodmanServiceRunner(
      undefined,
      (runtimeDir, resolved) => prepareManagedRuntimeDir(runtimeDir, { env: effectiveEnv }, resolved),
      undefined,
      runtimeEnv,
    );
  const skipSetupSocketProbe =
    externalSocketPath === undefined && managedSocketPath !== undefined && options.podmanApi === undefined;
  const machineRunner =
    options.podmanMachine ??
    (family === "linux" || runtimeBinDir === undefined
      ? undefined
      : makeSystemPodmanMachineRunner(
          managedRuntimePodmanArgv0(runtimeBinDir, platform),
          MANAGED_MACHINE_NAME,
          platform,
          undefined,
          effectiveEnv,
          runtimeEnv,
        ));
  const missingArtifactDownload: ArtifactDownload = () =>
    Effect.fail(
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "provider-lando runtime-bundle setup requires an injected artifactDownload function.",
        remediation:
          "Construct the provider through the core runtime provider registry so the shared artifact downloader can be injected.",
      }),
    );
  const rootlessProbes =
    options.rootlessProbes ??
    makeSystemRootlessProbes(
      effectiveEnv,
      options.runtimeRunDir === undefined ? {} : { runtimeDirForProbe: dirname(options.runtimeRunDir) },
    );
  const managedDeps = {
    platform,
    arch,
    shouldManageRuntime,
    env: effectiveEnv,
    ...(externalSocketPath === undefined ? {} : { externalSocketPath }),
    ...(socketPath === undefined ? {} : { socketPath }),
    ...(ensureSocketPath === undefined ? {} : { ensureSocketPath }),
    ...(podmanApi === undefined ? {} : { podmanApi }),
    podmanBin,
    serviceRunner,
    ...(machineRunner === undefined ? {} : { machineRunner }),
    rootlessProbes,
    ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
    ...(options.runtimeStorageDir === undefined ? {} : { runtimeStorageDir: options.runtimeStorageDir }),
    ...(options.runtimeRunDir === undefined ? {} : { runtimeRunDir: options.runtimeRunDir }),
    ...(options.runtimeConfigDir === undefined ? {} : { runtimeConfigDir: options.runtimeConfigDir }),
    ...(options.providerPidPath === undefined ? {} : { providerPidPath: options.providerPidPath }),
    ...(options.delegatedScopeHost === undefined ? {} : { delegatedScopeHost: options.delegatedScopeHost }),
    ...(options.runtimeLock === undefined ? {} : { runtimeLock: options.runtimeLock }),
    ...(options.runtimeShutdownStore === undefined
      ? {}
      : { runtimeShutdownStore: options.runtimeShutdownStore }),
    ...(options.runtimeGenerationStore === undefined
      ? {}
      : { runtimeGenerationStore: options.runtimeGenerationStore }),
    ...(options.runtimeNetwork === undefined ? {} : { runtimeNetwork: options.runtimeNetwork }),
    ...(options.machineNetwork === undefined ? {} : { machineNetwork: options.machineNetwork }),
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(options.readinessPolicy === undefined ? {} : { readinessPolicy: options.readinessPolicy }),
    ...(options.artifactDownload === undefined ? {} : { artifactDownload: options.artifactDownload }),
    ...(options.nftCacheDir === undefined ? {} : { nftCacheDir: options.nftCacheDir }),
    ...(options._catatonitPackage === undefined ? {} : { _catatonitPackage: options._catatonitPackage }),
  };
  const managedEnsure = makeManagedRuntimeEnsure(managedDeps);
  const podmanStorage =
    podmanApi === undefined ? undefined : makePodmanStorageIdentity(podmanApi, socketPath ?? "", LANDO_CTX);
  // Reading identity observes a reachable store; it does not start the managed runtime.
  const readEngineIdentity = podmanStorage?.read().pipe(Effect.catch(() => Effect.succeed(undefined)));
  const windowsPublished = makeWindowsPublishedLifecycle({
    providerId,
    platform,
    shouldManageRuntime,
    ctx: LANDO_CTX,
    ...(podmanApi === undefined ? {} : { podmanApi }),
    ...(machineRunner === undefined ? {} : { machineRunner }),
    ...(options.appliedPlanState === undefined ? {} : { appliedPlanState: options.appliedPlanState }),
  });

  return Effect.gen(function* () {
    const {
      capabilities: resolvedBaseCapabilities,
      engineIdentity,
      managedCapabilities,
    } = yield* resolveManagedProviderCapabilities({
      ...managedDeps,
      canEnsure: managedEnsure.canEnsure,
      hasExplicitPodmanApi: options.podmanApi !== undefined,
      ...(readEngineIdentity === undefined ? {} : { readEngineIdentity }),
    });
    const privateStorageReclaim =
      shouldManageRuntime &&
      family === "linux" &&
      podmanApi !== undefined &&
      readEngineIdentity !== undefined;
    const baseCapabilities = {
      ...resolvedBaseCapabilities,
      ...(privateStorageReclaim ? { privateStorageReclaim: true as const } : {}),
    };
    const managedControls = yield* resolveManagedRuntimeControls({
      platform,
      shouldManageRuntime,
      canEnsure: managedEnsure.canEnsure,
      env: effectiveEnv,
      ...(podmanApi === undefined ? {} : { podmanApi }),
      podmanBin,
      serviceRunner,
      ...(managedSocketPath === undefined ? {} : { managedSocketPath }),
      ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
      ...(options.runtimeStorageDir === undefined ? {} : { runtimeStorageDir: options.runtimeStorageDir }),
      ...(options.runtimeRunDir === undefined ? {} : { runtimeRunDir: options.runtimeRunDir }),
      ...(options.runtimeConfigDir === undefined ? {} : { runtimeConfigDir: options.runtimeConfigDir }),
      ...(options.providerPidPath === undefined ? {} : { providerPidPath: options.providerPidPath }),
    });

    const processRunnerOption =
      options.processRunner === undefined ? yield* Effect.serviceOption(ProcessRunner) : undefined;
    const processRunner =
      options.processRunner ?? (processRunnerOption?._tag === "Some" ? processRunnerOption.value : undefined);
    // A caller that injects host probes owns every host fact, including the user manager.
    const userManagerHost =
      options.userManagerHost ??
      (options.rootlessProbes === undefined
        ? makeSystemUserManagerHost(existsSync, processRunner, effectiveEnv)
        : undefined);
    const setupAccountUser = userManagerHost?.account()?.user ?? resolveProcessUserName(effectiveEnv);
    const windowsStdinOptions =
      processRunner === undefined
        ? undefined
        : { podmanBin, connectionName: `${MANAGED_MACHINE_NAME}-root`, processRunner };
    const shouldUseWindowsStdinCli = (command: CommandSpec) =>
      family === "win32" &&
      shouldManageRuntime &&
      command.stdinStream !== undefined &&
      command.tty !== true &&
      command.terminalSize === undefined &&
      command.terminalResize === undefined;
    const missingWindowsStdinRunner = (target: ExecTarget) =>
      new ServiceExecError({
        providerId: "lando",
        operation: "exec",
        service: target.service,
        message: "Managed Windows Podman stdin execution requires ProcessRunner.",
        remediation: "Retry with the standard Lando runtime layer that provides ProcessRunner.",
      });

    const freshPlanFor = (
      target: Parameters<RuntimeProviderShape["bringDown"]>[0],
      requireReceipt: boolean,
      resolveCachedPlan: CachedPlanResolver,
    ) =>
      readFreshPlanForTeardown({
        providerId,
        ...(options.appliedPlanState === undefined ? {} : { state: options.appliedPlanState }),
        target,
        requireReceipt,
        resolveCachedPlan,
      });

    const assembled = assembleContainerRuntimeProvider({
      providerId,
      providerName: "provider-lando",
      platform,
      ctx: LANDO_CTX,
      ...(podmanApi === undefined ? {} : { api: podmanApi }),
      capabilities: baseCapabilities,
      dialect: {
        pull: libpodPullDialect,
        wait: libpodWaitDialect,
        volumeCreationLabels: podmanVolumeCreationLabels,
        startFailureRemediation: makeLandoStartFailureRemediation(platform),
      },
      appliedState: {
        ...(options.appliedPlanState === undefined ? {} : { store: options.appliedPlanState }),
        sanitize: options.sanitizeAppliedPlan,
        load: loadAppliedPlanStrict,
        persist: persistAppliedPlan,
        remove: removeAppliedPlan,
        noPlanError: makeNoPlanError,
      },
      ...(socketPath === undefined
        ? {}
        : {
            endpointNamespace: socketPath.startsWith("/") ? `unix://${socketPath}` : socketPath,
            daemonUrl: socketPath,
          }),
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      ...(podmanStorage === undefined ? {} : { podmanStorage }),
      userDataRoot: options.userDataRoot,
      env: effectiveEnv,
      ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
      ...(options.logFileAccess === undefined ? {} : { logFileAccess: options.logFileAccess }),
      ...(options.locateContainerHelper === undefined
        ? {}
        : { locateContainerHelper: options.locateContainerHelper }),
      ...(options.resolveContainerHelper === undefined
        ? {}
        : { resolveContainerHelper: options.resolveContainerHelper }),
      lifecycle: {
        beforeOperation: managedEnsure.beforeOperation,
        beforeArtifactWrite: managedEnsure.ensureBefore,
        prepareApplyPlan: managedEnsure.preparePlan,
        transformPlan: windowsPublished.physicalNetworkPlan,
        wrap: windowsPublished.withGlobalPublishedLifecycle,
        beforeRestart: Effect.fnUntraced(function* (plan, target, { resolvePlan }) {
          const refreshGlobal = shouldManageRuntime && family === "win32" && String(plan.id) === "global";
          if (!refreshGlobal) return plan;
          const currentPlan = yield* freshPlanFor({ app: target.app, plan }, true, resolvePlan);
          if (currentPlan === undefined || currentPlan.services[target.service] === undefined) {
            return yield* Effect.fail(
              new ProviderUnavailableError({
                providerId,
                operation: "restart",
                message: "The global service is absent from the saved applied plan.",
                remediation: "Inspect the applied global service state and retry after it is reconciled.",
              }),
            );
          }
          return currentPlan;
        }),
        afterRestart: (activePlan, target) =>
          windowsPublished
            .physicalNetworkPlan(activePlan)
            .pipe(
              Effect.flatMap((physicalPlan) =>
                windowsPublished.reconcilePublishedServices(physicalPlan, target.service),
              ),
            ),
        afterApply: (physicalPlan) => windowsPublished.reconcilePublishedServices(physicalPlan),
        afterBringDown: (physicalPlan) => reapPlanExecConmons(runtimeBinDir, physicalPlan),
        afterBringDownObserved: (observed) =>
          runtimeBinDir === undefined || observed.containerId === undefined
            ? Effect.void
            : reapLingeringExecConmons({
                conmonPath: managedConmonPath(runtimeBinDir),
                containerIds: new Set([observed.containerId]),
              }),
        resolveBringDownPlan: (target, { resolvePlan }) =>
          freshPlanFor(target, false, resolvePlan).pipe(
            Effect.map((recordedPlan) => ({
              plan: recordedPlan ?? target.plan,
              ...(recordedPlan === undefined ? {} : { recordedPlan }),
            })),
          ),
      },
      serviceOverrides: {
        exec: (baseExec) => (plan, target, command) =>
          shouldUseWindowsStdinCli(command)
            ? windowsStdinOptions === undefined
              ? Effect.fail(missingWindowsStdinRunner(target))
              : windowsStdinExec(plan, target, command, windowsStdinOptions)
            : baseExec(plan, target, command),
        execStream: (baseExecStream) => (plan, target, command) =>
          shouldUseWindowsStdinCli(command)
            ? windowsStdinOptions === undefined
              ? Stream.fail(missingWindowsStdinRunner(target))
              : windowsStdinExecStream(plan, target, command, windowsStdinOptions)
            : baseExecStream(plan, target, command),
      },
    });
    const { planState } = assembled;
    const plans = planState.appliedPlans.plans;

    const loadPlansForList =
      options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
        ? Effect.sync(() => Array.from(plans.values()))
        : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
            Effect.tap(({ plans: diskPlans }) =>
              Effect.sync(() => {
                plans.clear();
                for (const diskPlan of diskPlans) {
                  plans.set(diskPlan.id, diskPlan);
                }
              }),
            ),
            Effect.map(({ plans: diskPlans }) => diskPlans),
          );

    const windowsFileSync = makeWindowsFileSyncOps({
      platform,
      shouldManageRuntime,
      ctx: LANDO_CTX,
      ...(podmanApi === undefined || readEngineIdentity === undefined
        ? {}
        : { podman: { api: podmanApi, readEngineIdentity } }),
      ...(options.appliedPlanState === undefined ? {} : { appliedPlanState: options.appliedPlanState }),
      ensureEffect: managedEnsure.ensureEffect,
    });
    const setupOps = makeManagedSetupOperations({
      platform,
      arch,
      effectiveEnv,
      machineCreateEnv: runtimeEnv,
      shouldManageRuntime,
      canEnsure: managedEnsure.canEnsure,
      skipSetupSocketProbe,
      ...(socketPath === undefined ? {} : { socketPath }),
      ...(managedSocketPath === undefined ? {} : { managedSocketPath }),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
      ...(options.runtimeRunDir === undefined ? {} : { runtimeRunDir: options.runtimeRunDir }),
      ...(options.runtimeConfigDir === undefined ? {} : { runtimeConfigDir: options.runtimeConfigDir }),
      ...(options.providerPidPath === undefined ? {} : { providerPidPath: options.providerPidPath }),
      ...(options.nftCacheDir === undefined ? {} : { nftCacheDir: options.nftCacheDir }),
      ...(podmanApi === undefined ? {} : { podmanApi }),
      ...(options.podmanCommand === undefined ? {} : { podmanCommand: options.podmanCommand }),
      ...(options.podmanMachine === undefined ? {} : { podmanMachine: options.podmanMachine }),
      serviceRunner,
      rootlessProbes,
      ...(userManagerHost === undefined ? {} : { userManagerHost }),
      setupAccountUser,
      ...(options.linuxHostRelease === undefined ? {} : { linuxHostRelease: options.linuxHostRelease }),
      ...(options.runtimeBundleDownloader === undefined
        ? {}
        : { runtimeBundleDownloader: options.runtimeBundleDownloader }),
      ...(options.artifactDownload === undefined ? {} : { artifactDownload: options.artifactDownload }),
      missingArtifactDownload,
      ...(options._catatonitPackage === undefined ? {} : { _catatonitPackage: options._catatonitPackage }),
      ...(options.smokeRetryPolicy === undefined ? {} : { smokeRetryPolicy: options.smokeRetryPolicy }),
      ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
      withLaunchLock: managedEnsure.withLaunchLock,
      ensureEffect: managedEnsure.ensureEffect,
      ensureEffectFor: managedEnsure.ensureEffectFor,
      ...(managedCapabilities === undefined ? {} : { managedCapabilities }),
      resolvedCapabilities: assembled.capabilities,
    });

    const privateStorageMembers = privateStorageReclaim
      ? makePrivateStorageMembers({
          api: podmanApi,
          ctx: LANDO_CTX,
          platform,
          runtimeStorageDir: options.runtimeStorageDir,
          readEngineIdentity,
        })
      : {};

    const provider: RuntimeProviderWithContainerEvents = {
      ...RuntimeProvider.of({
        id: "lando",
        displayName: "Lando Runtime Provider",
        version: packageJson.version,
        platform,
        runtimeIdentity: socketPath ?? `lando:${platform}`,
        ...(engineIdentity === undefined ? {} : { engineIdentity }),
        ...(readEngineIdentity === undefined ? {} : { readEngineIdentity }),
        capabilities: {
          ...assembled.capabilities,
          ...(windowsFileSync.supportsPreparedVolume ? { fileSyncTargets: "prepared-volume" as const } : {}),
        },
        isAvailable: Effect.succeed(true),
        appliedPlans:
          options.appliedPlanState === undefined || options.appliedPlanStateDir === undefined
            ? Effect.succeed([])
            : listAppliedPlans(options.appliedPlanState, options.appliedPlanStateDir).pipe(
                Effect.map(({ plans }) => plans),
              ),
        ensureReady: managedEnsure.ensureEffect,
        ...windowsFileSync.operations,
        ...(windowsPublished.occupiedPublishPorts === undefined
          ? {}
          : { occupiedPublishPorts: windowsPublished.occupiedPublishPorts }),
        ...(windowsPublished.matchingPublishPorts === undefined
          ? {}
          : { matchingPublishPorts: windowsPublished.matchingPublishPorts }),
        ...(shouldManageRuntime && family === "win32" && stateDir !== undefined
          ? {
              openHostProxyBridge: makeWindowsHostProxyBridge({
                podmanBin,
                stateDir,
                machineName: MANAGED_MACHINE_NAME,
              }),
            }
          : {}),
        ...(shouldManageRuntime && family !== "linux" && stateDir !== undefined
          ? {
              openAgentSocketBridge: makeMachineSshBridge({
                podmanBin,
                stateDir,
                machineName: MANAGED_MACHINE_NAME,
                sshBinary: family === "win32" ? "ssh.exe" : "ssh",
                providerId: "lando",
                ...(options.machineSshBridgeHost === undefined ? {} : { host: options.machineSshBridgeHost }),
              }).openAgentSocketBridge,
            }
          : {}),
        ...setupOps,
        ...privateStorageMembers,
        getStatus: rejectIntelMacHost(platform, arch).pipe(
          Effect.andThen(
            providerStatus({
              api: podmanApi,
              platform: family,
              machine: machineRunner,
              ...(options.runtimeShutdownStore === undefined
                ? {}
                : { receipt: options.runtimeShutdownStore.read }),
              managedPaths: managedControls.statusManagedPaths,
            }),
          ),
        ),
        ...assembled.operations,
        ...(podmanApi && socketPath
          ? {
              inspectVolumeSnapshot: (snapshot) =>
                inspectPodmanSnapshot({ api: podmanApi, endpoint: socketPath, providerId }, snapshot),
            }
          : {}),
        bringDown: (target, bringDownOptions) =>
          assembled.operations
            .bringDown(target, bringDownOptions)
            .pipe(
              Effect.tap((outcome) =>
                outcome.kind === "removed"
                  ? windowsPublished.forgetRemovedServices(String(target.app), outcome.containers)
                  : Effect.void,
              ),
            ),
        bringDownObserved: (observed, containers) =>
          assembled.operations
            .bringDownObserved(observed, containers)
            .pipe(
              Effect.tap((outcome) =>
                windowsPublished.forgetRemovedServices(String(observed.app), [outcome]),
              ),
            ),
        quiesceForFileSync: (target) =>
          windowsPublished.withGlobalPublishedLifecycle(
            String(target.app),
            "quiesceForFileSync",
            Effect.gen(function* () {
              const plan = yield* freshPlanFor(target, true, planState.appliedPlans.resolvePlan);
              if (plan === undefined) {
                return yield* Effect.fail(
                  new ProviderUnavailableError({
                    providerId,
                    operation: "quiesceForFileSync",
                    message: "The applied app plan is unavailable; running writers cannot be verified.",
                    remediation:
                      "Recover the applied provider state before destroying an app with file sync.",
                  }),
                );
              }
              return yield* assembled
                .bringDownResolved({
                  app: target.app,
                  plan,
                  selectedPlan: target.plan,
                  recordedPlan: plan,
                  options: { containers: "remove", volumes: false, removeState: false },
                })
                .pipe(
                  Effect.map(({ containers, shutdownObservations }) => ({
                    containers,
                    ...(shutdownObservations === undefined ? {} : { shutdownObservations }),
                  })),
                );
            }),
          ),
        list: makeAppliedPlanServiceList({
          ...(podmanApi === undefined ? {} : { api: podmanApi }),
          ctx: LANDO_CTX,
          loadPlans: loadPlansForList,
          probeWhenEmpty: true,
        }),
      }),
      getRuntimeServiceStatus: managedControls.getRuntimeServiceStatus,
      getContainerDiedEvents:
        podmanApi === undefined ? Effect.succeed([]) : getContainerDiedEvents(podmanApi, { ctx: LANDO_CTX }),
      teardownRuntimeService: managedControls.teardownRuntimeService,
    };

    return provider satisfies RuntimeProviderShape;
  });
};

export const layer = (options: ProviderLayerOptions) =>
  Layer.effect(RuntimeProvider, makeRuntimeProvider(options));

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Reference Lando-managed RuntimeProvider implementation.",
  enabled: true,
  contributes: {
    providers: ["lando"],
    setup: {
      flags: [
        {
          name: "runtime-bundle-url",
          description: "Override the Lando-managed runtime bundle URL for setup.",
          type: "option",
        },
        {
          name: "runtime-bundle-sha256",
          description: "Pinned SHA-256 paired with --runtime-bundle-url for verifying a local bundle.",
          type: "option",
        },
        {
          name: "smoke",
          description: "Verify container run, image build, and healthcheck operations during setup.",
          type: "boolean",
        },
        {
          name: "enable-linger",
          description:
            "Approve enabling systemd lingering when no systemd user manager runs for you; setup cannot finish without it when your session has no runtime directory. It stays enabled across logout and reboot; --yes does not approve it.",
          type: "boolean",
        },
      ],
    },
  },
  entry: "./src/index.ts",
});

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  doctorChecks: [
    makeWslMountPropagationCheck(),
    makeManagedRuntimeSocketPathCheck(),
    makeManagedRuntimeDirCheck(),
    makeManagedRuntimeCgroupCheck(),
    makeManagedRuntimeCurrentCheck(),
  ],
  hostMaintainers: [
    {
      id: "lando-runtime-service",
      teardown: teardownManagedRuntime,
    },
    makeProviderHostMaintainer(),
  ],
  runtimeProviders: new Map([
    [
      ProviderId.make("lando"),
      {
        id: ProviderId.make("lando"),
        purge: Effect.fn("Lando.preflightMachinePurge")(function* (input) {
          if (input.platform !== "darwin" && input.platform !== "win32") return undefined;
          const endpoint =
            input.platform === "win32"
              ? WINDOWS_MANAGED_MACHINE_PIPE
              : runtimeLayoutPaths(input.dataRoot, input.platform).providerSocketPath;
          const ctx = providerContextForEnv(input.env);
          if (input.skipLiveResources === true)
            return yield* preflightDataRootPurgeRecords(ctx, {
              ...input,
              endpoint,
              pluginId: PLUGIN_NAME,
              reason:
                "the verified Lando-created machine is removed whole, so its resources are not listed or swept",
            });
          return yield* preflightRecordedPurge(
            ctx,
            { ...input, pluginId: PLUGIN_NAME },
            { list: listAppliedPlans, remove: removeAppliedPlan },
            { api: makeRuntimePodmanApiClient(endpoint, ctx), endpoint, dialect: "podman" },
          );
        }),
        declaredCapabilities: (platform, arch) =>
          declaredProviderLandoCapabilities(platform, arch, systemDelegatedScopeHost),
        resourceOwnership: (ctx, root) => makeResourceOwnershipStore("lando", ctx.stateStore).summary(root),
        appliedStateInventory: (ctx, scope) =>
          Effect.flatMap(PathsService, (paths) =>
            listAppliedPlans(ctx.stateStore, paths.pluginStateDir(PLUGIN_NAME), scope),
          ),
        readAppliedPlanStrict: (ctx, appId) => loadAppliedPlanStrict(ctx.stateStore, appId),
        pruneAppliedPlan: (ctx, target) => pruneAppliedPlan(ctx.stateStore, target),
        make: Effect.fn("RuntimeProvider.make")(function* (ctx) {
          const {
            paths,
            platform,
            env,
            locateContainerHelper,
            resolveContainerHelper,
            sanitizeAppliedPlan,
            eventService,
          } = yield* providerHostInputs;
          const downloader = yield* Downloader;
          const runtimeState = yield* makePluginRuntimeState(ctx);
          const settings = yield* RuntimeNetworkSettings;
          const network =
            settings === undefined
              ? {}
              : { runtimeNetwork: { settings, digestKey: makeDigestKey(ctx.stateStore) } };
          const stateDir = `${paths.roots.userDataRoot}/providers`;
          return yield* makeRuntimeProvider({
            platform,
            env,
            stateDir,
            userDataRoot: paths.roots.userDataRoot,
            appliedPlanState: ctx.stateStore,
            appliedPlanStateDir: paths.pluginStateDir(PLUGIN_NAME),
            runtimeBinDir: paths.runtimeBinDir,
            runtimeRunDir: paths.runtimeRunDir,
            runtimeStorageDir: paths.runtimeStorageDir,
            runtimeConfigDir: paths.runtimeConfigDir,
            providerSocketPath: paths.providerSocketPath,
            providerPidPath: paths.providerPidPath,
            delegatedScopeHost: systemDelegatedScopeHost,
            artifactDownload: makePluginArtifactDownload(downloader),
            ...(eventService === undefined ? {} : { eventService }),
            nftCacheDir: paths.toolDownloadsDir("nft"),
            locateContainerHelper,
            resolveContainerHelper,
            sanitizeAppliedPlan,
            ...network,
            ...(hostPlatformFamily(platform) === "linux"
              ? {}
              : {
                  machineNetwork: makeMachineNetworkSync({
                    platform,
                    podmanBin: managedRuntimePodmanArgv0(paths.runtimeBinDir, platform),
                    env: env ?? process.env,
                    stateDir,
                    stateStore: ctx.stateStore,
                    processRunner: yield* Effect.serviceOption(ProcessRunner),
                    ...(network.runtimeNetwork === undefined ? {} : { network: network.runtimeNetwork }),
                  }),
                }),
            ...runtimeState,
          });
        }),
      },
    ],
  ]),
});
