import { dirname } from "node:path";
import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { resolveManagedRuntimeDir } from "@lando/container-runtime/podman/managed-runtime-dir";
import type { ResolvedProviderOperation } from "@lando/container-runtime/runtime-provider";
import type { ProviderCapabilityError, ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { HostTeardownResult } from "@lando/sdk/plugins";
import type { RetryPolicy } from "@lando/sdk/probe";
import {
  type AppPlanBase,
  type EngineIdentity,
  type HostPlatform,
  type ProviderCapabilities,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import { Effect, Semaphore } from "effect";
import { inspectProviderEngine, mvpProviderCapabilities, withResourceControl } from "./capabilities.ts";
import type { CatatonitPackage } from "./catatonit-pins.ts";
import type { DelegatedScopeHost } from "./delegated-scope.ts";
import { ensureRuntime } from "./ensure-runtime.ts";
import type { RuntimeGenerationStore } from "./linux-runtime-generation.ts";
import type { MachineNetworkSync } from "./machine-network.ts";
import { managedResourceControl } from "./managed-resource-control.ts";
import { managedNativeHealthScheduling, withNativeHealth } from "./native-health-runtime.ts";
import { type PodmanServiceRunner, buildPodmanServiceArgs } from "./podman-service-runner.ts";
import type { RootlessProbes } from "./rootless-preflight.ts";
import type { ArtifactDownload } from "./runtime-bundle.ts";
import { readInstalledVersion } from "./runtime-extract.ts";
import type { RuntimeNetwork } from "./runtime-network.ts";
import type { RuntimeShutdownStore } from "./runtime-shutdown.ts";
import {
  type RuntimeServiceStatus,
  probeRuntimeServiceStatus,
  teardownRuntimeService as teardownManagedRuntimeService,
} from "./runtime-status.ts";
import type { PodmanMachineRunner, RuntimeSetupProgress } from "./setup.ts";

export interface ManagedRuntimeLifecycleDeps {
  readonly platform: HostPlatform;
  readonly arch: string;
  readonly shouldManageRuntime: boolean;
  /** Invocation environment used to resolve the runtime base, matching rootless preflight. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly externalSocketPath?: string;
  readonly socketPath?: string;
  readonly ensureSocketPath?: string;
  readonly podmanApi?: PodmanApiClient;
  readonly podmanBin: string;
  readonly serviceRunner: PodmanServiceRunner;
  readonly machineRunner?: PodmanMachineRunner;
  readonly rootlessProbes: RootlessProbes;
  readonly runtimeBinDir?: string;
  readonly runtimeStorageDir?: string;
  readonly runtimeRunDir?: string;
  readonly runtimeConfigDir?: string;
  readonly providerPidPath?: string;
  readonly delegatedScopeHost?: DelegatedScopeHost;
  readonly runtimeLock?: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  readonly runtimeShutdownStore?: RuntimeShutdownStore;
  readonly runtimeGenerationStore?: RuntimeGenerationStore;
  readonly runtimeNetwork?: RuntimeNetwork;
  readonly machineNetwork?: MachineNetworkSync;
  readonly stateDir?: string;
  readonly readinessPolicy?: RetryPolicy;
  readonly artifactDownload?: ArtifactDownload;
  readonly nftCacheDir?: string;
  readonly _catatonitPackage?: CatatonitPackage;
}

export interface ManagedRuntimeEnsure {
  readonly canEnsure: boolean;
  readonly withLaunchLock: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  readonly ensureEffectFor: (
    progress?: RuntimeSetupProgress,
    runtimeBundleVersion?: string,
    prepareNativeInit?: boolean,
  ) => Effect.Effect<void, ProviderUnavailableError>;
  readonly ensureEffect: Effect.Effect<void, ProviderUnavailableError>;
  readonly preparePlan: (plan: AppPlanBase) => Effect.Effect<void, ProviderUnavailableError>;
  readonly beforeOperation: (
    operation: ResolvedProviderOperation,
    plan?: AppPlanBase,
    service?: keyof AppPlanBase["services"],
  ) => Effect.Effect<void, ProviderUnavailableError>;
  readonly ensureBefore: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderUnavailableError, R>;
}

export const makeManagedRuntimeEnsure = (deps: ManagedRuntimeLifecycleDeps): ManagedRuntimeEnsure => {
  const {
    platform,
    arch,
    shouldManageRuntime,
    env,
    ensureSocketPath,
    podmanApi,
    podmanBin,
    serviceRunner,
    machineRunner,
    rootlessProbes,
    runtimeBinDir,
    runtimeStorageDir,
    runtimeRunDir,
    runtimeConfigDir,
    providerPidPath,
    delegatedScopeHost,
    runtimeLock,
    runtimeShutdownStore,
    runtimeGenerationStore,
    runtimeNetwork,
    machineNetwork,
    stateDir,
    readinessPolicy,
    artifactDownload,
    nftCacheDir,
    _catatonitPackage,
  } = deps;
  const family = hostPlatformFamily(platform);
  const canEnsure =
    podmanApi !== undefined &&
    shouldManageRuntime &&
    ensureSocketPath !== undefined &&
    runtimeStorageDir !== undefined &&
    runtimeRunDir !== undefined &&
    runtimeConfigDir !== undefined &&
    providerPidPath !== undefined;

  const ensureGuard = Semaphore.makeUnsafe(1);
  const withLaunchLock = <A, E>(body: Effect.Effect<A, E>) =>
    ensureGuard.withPermits(1)(runtimeLock?.(body) ?? body);

  const ensureEffectFor = (
    progress?: RuntimeSetupProgress,
    runtimeBundleVersion?: string,
    prepareNativeInit = false,
  ): Effect.Effect<void, ProviderUnavailableError> =>
    canEnsure
      ? ensureRuntime({
          platform,
          arch,
          prepareNativeInit,
          ...(env === undefined ? {} : { env }),
          ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
          podmanApi,
          serviceRunner,
          ...(machineRunner === undefined ? {} : { machineRunner }),
          podmanBin,
          storageDir: runtimeStorageDir,
          runRoot: runtimeRunDir,
          configDir: runtimeConfigDir,
          socketPath: ensureSocketPath,
          pidPath: providerPidPath,
          ...(runtimeBundleVersion === undefined ? {} : { runtimeBundleVersion }),
          rootlessProbes,
          ...(family === "linux" && delegatedScopeHost !== undefined
            ? { delegatedScope: delegatedScopeHost }
            : {}),
          withLaunchLock: progress === undefined ? withLaunchLock : (body) => body,
          ...(runtimeShutdownStore === undefined ? {} : { admit: runtimeShutdownStore.admit }),
          ...(runtimeGenerationStore === undefined ? {} : { generationStore: runtimeGenerationStore }),
          ...(runtimeNetwork === undefined ? {} : { runtimeNetwork }),
          ...(machineNetwork === undefined ? {} : { machineNetwork }),
          ...(stateDir === undefined ? {} : { stateDir }),
          ...(readinessPolicy === undefined ? {} : { readinessPolicy }),
          ...(progress === undefined
            ? {}
            : {
                setupProgress: {
                  helpers: (body) => progress.run("helpers", body),
                  launch: (body) => progress.run("launch", body),
                  readiness: (body) => progress.run("readiness", body),
                },
              }),
          ...(artifactDownload !== undefined &&
          nftCacheDir !== undefined &&
          runtimeBinDir !== undefined &&
          family === "linux"
            ? {
                nftProvision: {
                  download: artifactDownload,
                  cacheDir: nftCacheDir,
                  arch,
                },
              }
            : {}),
          ...(prepareNativeInit && family === "linux" && runtimeBinDir !== undefined
            ? {
                catatonitProvision: {
                  runtimeBinDir,
                  arch,
                  ...(_catatonitPackage === undefined ? {} : { package: _catatonitPackage }),
                },
              }
            : {}),
        })
      : Effect.void;

  const ensureEffect = ensureEffectFor();
  const preparePlan = (plan: AppPlanBase) =>
    ensureEffectFor(
      undefined,
      undefined,
      Object.values(plan.services).some((service) => service.init === true),
    );
  const beforeOperation = (
    operation: ResolvedProviderOperation,
    plan?: AppPlanBase,
    service?: keyof AppPlanBase["services"],
  ): Effect.Effect<void, ProviderUnavailableError> => {
    switch (operation) {
      case "restart":
      case "resume":
        return ensureEffectFor(
          undefined,
          undefined,
          service !== undefined && plan?.services[service]?.init === true,
        );
      case "run":
      case "runStream":
      case "exportVolume":
      case "importVolume":
      case "snapshotVolume":
      case "restoreVolume":
      case "importArtifact":
        return ensureEffect;
      case "readContainerSecrets":
      case "suspend":
      case "waitForExit":
      case "exec":
      case "execStream":
      case "inspect":
      case "locateVolume":
      case "volumeHolders":
      case "observeVolume":
      case "observeBoundVolume":
      case "adoptVolume":
      case "removeVolumeSnapshot":
      case "listVolumeSnapshots":
      case "listVolumes":
      case "removeVolume":
      case "copyToService":
      case "copyFromService":
      case "exportArtifact":
        return Effect.void;
      default: {
        const exhaustive: never = operation;
        return exhaustive;
      }
    }
  };
  const ensureBefore = <A, E, R>(effect: Effect.Effect<A, E, R>) => ensureEffect.pipe(Effect.andThen(effect));

  return {
    canEnsure,
    withLaunchLock,
    ensureEffectFor,
    ensureEffect,
    preparePlan,
    beforeOperation,
    ensureBefore,
  };
};

export interface ResolvedManagedCapabilities {
  readonly capabilities: ProviderCapabilities;
  readonly engineIdentity?: EngineIdentity;
  readonly managedCapabilities?: Effect.Effect<ProviderCapabilities>;
}

export const resolveManagedProviderCapabilities = Effect.fnUntraced(function* (
  deps: ManagedRuntimeLifecycleDeps & {
    readonly canEnsure: boolean;
    readonly hasExplicitPodmanApi: boolean;
  },
): Effect.fn.Return<ResolvedManagedCapabilities, ProviderCapabilityError | ProviderUnavailableError> {
  const {
    platform,
    arch,
    canEnsure,
    hasExplicitPodmanApi,
    externalSocketPath,
    socketPath,
    ensureSocketPath,
    podmanApi,
    podmanBin,
    serviceRunner,
    runtimeBinDir,
    runtimeStorageDir,
    runtimeRunDir,
    runtimeConfigDir,
    providerPidPath,
    env,
  } = deps;
  const family = hostPlatformFamily(platform);
  const shouldProbeCapabilities = hasExplicitPodmanApi || externalSocketPath !== undefined;
  const delegatedScopeHost = family === "linux" ? deps.delegatedScopeHost : undefined;
  const managedServiceSpec =
    canEnsure &&
    runtimeStorageDir !== undefined &&
    runtimeRunDir !== undefined &&
    runtimeConfigDir !== undefined &&
    ensureSocketPath !== undefined
      ? buildPodmanServiceArgs({
          podmanBin,
          storageDir: runtimeStorageDir,
          runRoot: runtimeRunDir,
          configDir: runtimeConfigDir,
          socketPath: ensureSocketPath,
          privateRuntimeDir: undefined,
          ...(env === undefined ? {} : { env }),
        })
      : undefined;
  const managedCapabilities =
    !shouldProbeCapabilities &&
    canEnsure &&
    managedServiceSpec !== undefined &&
    delegatedScopeHost !== undefined &&
    providerPidPath !== undefined &&
    podmanApi !== undefined
      ? managedResourceControl({
          platform,
          host: delegatedScopeHost,
          pidPath: providerPidPath,
          spec: managedServiceSpec,
          serviceRunner,
          podmanApi,
        }).pipe(
          Effect.map((control) => withResourceControl(mvpProviderCapabilities(platform, arch), control)),
        )
      : undefined;
  const inspected =
    shouldProbeCapabilities && podmanApi !== undefined
      ? yield* inspectProviderEngine(podmanApi, platform)
      : undefined;
  const engineIdentity =
    inspected === undefined || socketPath === undefined
      ? undefined
      : podmanEngineIdentity(inspected.info, socketPath);
  const baseCapabilities =
    inspected === undefined
      ? (managedCapabilities ?? Effect.succeed(mvpProviderCapabilities(platform, arch)))
      : Effect.succeed(inspected.capabilities);
  // Only the managed Linux service can be vouched for; an external socket keeps `serviceHealth: none`.
  const capabilitiesEffect =
    !shouldProbeCapabilities &&
    family === "linux" &&
    runtimeBinDir !== undefined &&
    runtimeRunDir !== undefined &&
    providerPidPath !== undefined &&
    managedServiceSpec !== undefined
      ? Effect.zipWith(
          baseCapabilities,
          readInstalledVersion(runtimeBinDir).pipe(
            Effect.flatMap((installedVersion) =>
              managedNativeHealthScheduling({
                installedVersion,
                runRoot: runtimeRunDir,
                pidPath: providerPidPath,
                spec: managedServiceSpec,
                serviceRunner,
              }),
            ),
          ),
          withNativeHealth,
        )
      : baseCapabilities;
  const resolved = yield* capabilitiesEffect;
  return {
    capabilities: {
      ...resolved,
      artifactBuild: podmanApi !== undefined && resolved.artifactBuild,
      artifactPull: podmanApi !== undefined && resolved.artifactPull,
    },
    ...(engineIdentity === undefined ? {} : { engineIdentity }),
    ...(managedCapabilities === undefined ? {} : { managedCapabilities }),
  };
});

const probeRuntimeSocketStatus = (podmanApi?: PodmanApiClient): Effect.Effect<RuntimeServiceStatus> => {
  if (podmanApi === undefined) {
    return Effect.succeed({ running: false, socketReachable: false, ownedServiceProcess: false });
  }
  return podmanApi.info.pipe(
    Effect.as({ running: true, socketReachable: true, ownedServiceProcess: false }),
    Effect.catchCause(() =>
      Effect.succeed({ running: false, socketReachable: false, ownedServiceProcess: false }),
    ),
  );
};

export interface ManagedRuntimeControls {
  readonly getRuntimeServiceStatus: Effect.Effect<RuntimeServiceStatus>;
  readonly teardownRuntimeService: Effect.Effect<HostTeardownResult>;
  readonly statusManagedPaths?: {
    readonly runtimeBinDir: string;
    readonly providerSocketPath: string;
    readonly providerPidPath: string;
  };
}

export const resolveManagedRuntimeControls = Effect.fnUntraced(function* (input: {
  readonly platform: HostPlatform;
  readonly shouldManageRuntime: boolean;
  readonly canEnsure: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly podmanApi?: PodmanApiClient;
  readonly podmanBin: string;
  readonly serviceRunner: PodmanServiceRunner;
  readonly managedSocketPath?: string;
  readonly runtimeBinDir?: string;
  readonly runtimeStorageDir?: string;
  readonly runtimeRunDir?: string;
  readonly runtimeConfigDir?: string;
  readonly providerPidPath?: string;
}): Effect.fn.Return<ManagedRuntimeControls> {
  const {
    platform,
    shouldManageRuntime,
    canEnsure,
    env,
    podmanApi,
    podmanBin,
    serviceRunner,
    managedSocketPath,
    runtimeBinDir,
    runtimeStorageDir,
    runtimeRunDir,
    runtimeConfigDir,
    providerPidPath,
  } = input;
  const family = hostPlatformFamily(platform);
  const privateRuntimeDir =
    shouldManageRuntime && family === "linux" && runtimeRunDir !== undefined
      ? yield* resolveManagedRuntimeDir(dirname(runtimeRunDir), env === undefined ? {} : { env })
      : undefined;

  const hasManagedRuntimeLayout =
    shouldManageRuntime &&
    managedSocketPath !== undefined &&
    runtimeStorageDir !== undefined &&
    runtimeRunDir !== undefined &&
    runtimeConfigDir !== undefined &&
    providerPidPath !== undefined;

  const getRuntimeServiceStatus = hasManagedRuntimeLayout
    ? probeRuntimeServiceStatus({
        ...(podmanApi === undefined ? {} : { podmanApi }),
        serviceRunner,
        spec: buildPodmanServiceArgs({
          podmanBin,
          storageDir: runtimeStorageDir,
          runRoot: runtimeRunDir,
          configDir: runtimeConfigDir,
          socketPath: managedSocketPath,
          privateRuntimeDir,
          ...(env === undefined ? {} : { env }),
        }),
        pidPath: providerPidPath,
      })
    : probeRuntimeSocketStatus(podmanApi);

  const teardownRuntimeService =
    hasManagedRuntimeLayout && runtimeBinDir !== undefined
      ? teardownManagedRuntimeService({
          paths: {
            platform,
            runtimeBinDir,
            runtimeStorageDir,
            runtimeRunDir,
            runtimeConfigDir,
            providerSocketPath: managedSocketPath,
            providerPidPath,
          },
          ...(env === undefined ? {} : { env }),
        })
      : Effect.succeed<HostTeardownResult>({ state: "idle" });

  const statusManagedPaths =
    canEnsure &&
    runtimeBinDir !== undefined &&
    managedSocketPath !== undefined &&
    providerPidPath !== undefined
      ? {
          runtimeBinDir,
          providerSocketPath: managedSocketPath,
          providerPidPath,
        }
      : undefined;

  return {
    getRuntimeServiceStatus,
    teardownRuntimeService,
    ...(statusManagedPaths === undefined ? {} : { statusManagedPaths }),
  };
});
