import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import type { BringUpOptions } from "@lando/container-runtime/podman/bring-up";
import { findSshClient } from "@lando/container-runtime/podman/machine-ssh-bridge";
import { ProviderUnavailableError, type StateStoreError } from "@lando/sdk/errors";
import type { RetryPolicy } from "@lando/sdk/probe";
import { type HostPlatform, type ProviderCapabilities, hostPlatformFamily } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Ref } from "effect";
import packageJson from "../package.json";
import type { CatatonitPackage } from "./catatonit-pins.ts";
import { readRuntimePid } from "./linux-runtime-reaper.ts";
import { validateManagedSocketPath } from "./managed-runtime-socket-path.ts";
import { runtimeSchedulesNativeHealth, serviceSchedulesNativeHealth } from "./native-health-runtime.ts";
import type { PodmanServiceRunner } from "./podman-service-runner.ts";
import { applyPrerequisiteHostChanges } from "./prerequisite-changes.ts";
import {
  type LinuxHostRelease,
  planPrerequisiteHostChanges,
  readLinuxHostRelease,
} from "./prerequisite-provision.ts";
import { type RootlessProbes, classifyRootlessFailure } from "./rootless-preflight.ts";
import { type ArtifactDownload, makeDefaultRuntimeBundleDownloader } from "./runtime-bundle.ts";
import {
  type PodmanCommandRunner,
  type PodmanMachineRunner,
  type RuntimeBundleDownloader,
  type RuntimeSetupProgress,
  setupProviderLando,
} from "./setup.ts";
import { runSmokeReadinessProbe } from "./smoke-probe.ts";
import type { UserManagerHost } from "./user-manager.ts";
import { hasHostSystemd } from "./user-systemd-session.ts";

export interface ManagedSetupBridgeDeps {
  readonly platform: HostPlatform;
  readonly arch: string;
  readonly effectiveEnv: Readonly<Record<string, string | undefined>>;
  readonly machineCreateEnv: Readonly<Record<string, string | undefined>>;
  readonly shouldManageRuntime: boolean;
  readonly canEnsure: boolean;
  readonly skipSetupSocketProbe: boolean;
  readonly socketPath?: string;
  readonly managedSocketPath?: string;
  readonly stateDir?: string;
  readonly runtimeBinDir?: string;
  readonly runtimeRunDir?: string;
  readonly runtimeConfigDir?: string;
  readonly providerPidPath?: string;
  readonly nftCacheDir?: string;
  readonly podmanApi?: PodmanApiClient;
  readonly podmanCommand?: PodmanCommandRunner;
  readonly podmanMachine?: PodmanMachineRunner;
  readonly serviceRunner: PodmanServiceRunner;
  readonly rootlessProbes: RootlessProbes;
  readonly userManagerHost?: UserManagerHost;
  readonly setupAccountUser?: string | undefined;
  readonly linuxHostRelease?: LinuxHostRelease;
  readonly runtimeBundleDownloader?: RuntimeBundleDownloader;
  readonly artifactDownload?: ArtifactDownload;
  readonly missingArtifactDownload: ArtifactDownload;
  readonly _catatonitPackage?: CatatonitPackage;
  readonly smokeRetryPolicy?: RetryPolicy;
  readonly eventService?: BringUpOptions["eventService"];
  readonly withLaunchLock: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  readonly ensureEffect: Effect.Effect<void, ProviderUnavailableError>;
  readonly ensureEffectFor: (
    progress?: RuntimeSetupProgress,
    runtimeBundleVersion?: string,
    prepareNativeInit?: boolean,
  ) => Effect.Effect<void, ProviderUnavailableError>;
  readonly managedCapabilities?: Effect.Effect<ProviderCapabilities>;
  readonly resolvedCapabilities: ProviderCapabilities;
}

interface SetupVersions {
  readonly runtimeVersion?: string;
  readonly bundleVersion?: string;
}

export const makeManagedSetupOperations = (
  deps: ManagedSetupBridgeDeps,
): Pick<RuntimeProviderShape, "planHostChanges" | "setup" | "getVersions"> => {
  const {
    platform,
    arch,
    effectiveEnv,
    machineCreateEnv,
    shouldManageRuntime,
    canEnsure,
    skipSetupSocketProbe,
    socketPath,
    managedSocketPath,
    stateDir,
    runtimeBinDir,
    runtimeRunDir,
    runtimeConfigDir,
    providerPidPath,
    nftCacheDir,
    podmanApi,
    podmanCommand,
    podmanMachine,
    serviceRunner,
    rootlessProbes,
    userManagerHost,
    setupAccountUser,
    linuxHostRelease,
    runtimeBundleDownloader,
    artifactDownload,
    missingArtifactDownload,
    _catatonitPackage,
    smokeRetryPolicy,
    eventService,
    withLaunchLock,
    ensureEffect,
    ensureEffectFor,
    managedCapabilities,
    resolvedCapabilities,
  } = deps;
  const family = hostPlatformFamily(platform);
  const versionsRef = Ref.makeUnsafe<SetupVersions>({});

  const makeSetupRuntimeBundleDownloader = (
    url?: string,
    sha256?: string,
  ): RuntimeBundleDownloader | undefined =>
    stateDir === undefined
      ? undefined
      : makeDefaultRuntimeBundleDownloader({
          stateDir,
          platform,
          arch,
          ...(url === undefined ? { env: effectiveEnv } : { env: {} }),
          ...(url === undefined ? {} : { url }),
          ...(sha256 === undefined ? {} : { sha256 }),
          artifactDownload: artifactDownload ?? missingArtifactDownload,
        });

  return {
    planHostChanges: Effect.fn("RuntimeProvider.planHostChanges")(function* () {
      if (shouldManageRuntime && family === "linux") {
        if (managedSocketPath !== undefined) {
          const invalidSocketPath = validateManagedSocketPath(managedSocketPath, {
            operation: "plan-setup",
          });
          if (invalidSocketPath !== undefined) {
            return yield* Effect.fail(invalidSocketPath);
          }
        }
        return yield* planPrerequisiteHostChanges({
          platform,
          host: linuxHostRelease ?? readLinuxHostRelease(),
          probes: rootlessProbes,
          user: setupAccountUser,
          hasSystemd: hasHostSystemd(),
          ...(userManagerHost === undefined ? {} : { userManager: userManagerHost }),
        });
      }
      if (
        shouldManageRuntime &&
        family === "win32" &&
        process.platform === "win32" &&
        findSshClient("ssh.exe") === undefined
      ) {
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "plan-setup",
            message: "Windows OpenSSH Client is required for Lando container-to-host commands.",
            remediation:
              "Install Windows OpenSSH Client in Settings > System > Optional features, then rerun `lando setup`.",
          }),
        );
      }
      return [];
    }),
    setup: Effect.fn("RuntimeProvider.setup")(function* (setupOptions) {
      const smokeEnabled = Reflect.get(setupOptions.setupFlags ?? {}, "smoke") === true;
      const resolvedBundleDownloader = !shouldManageRuntime
        ? undefined
        : setupOptions.runtimeBundleUrl === undefined
          ? (runtimeBundleDownloader ?? makeSetupRuntimeBundleDownloader(undefined, undefined))
          : makeSetupRuntimeBundleDownloader(setupOptions.runtimeBundleUrl, setupOptions.runtimeBundleSha256);
      const result = yield* setupProviderLando({
        withRuntimeLock: withLaunchLock,
        endpointOwnership: shouldManageRuntime ? "managed" : "external",
        env: effectiveEnv,
        machineCreateEnv,
        ...(podmanApi === undefined ? {} : { podmanApi }),
        ...(podmanCommand === undefined ? {} : { podmanCommand }),
        ...(podmanMachine === undefined ? {} : { podmanMachine }),
        ...(shouldManageRuntime && artifactDownload !== undefined && nftCacheDir !== undefined
          ? { nftArtifactDownload: artifactDownload, nftCacheDir }
          : {}),
        platform,
        arch,
        ...(resolvedBundleDownloader === undefined
          ? {}
          : { runtimeBundleDownloader: resolvedBundleDownloader }),
        ...(stateDir === undefined ? {} : { stateDir }),
        ...(!shouldManageRuntime || runtimeBinDir === undefined ? {} : { runtimeBinDir }),
        ...(!shouldManageRuntime || runtimeConfigDir === undefined ? {} : { runtimeConfigDir }),
        ...(socketPath === undefined ? {} : { socketPath }),
        ...(skipSetupSocketProbe ? { skipSocketProbe: true } : {}),
        ...(smokeEnabled && canEnsure ? { smoke: true } : {}),
        ...(canEnsure && podmanApi !== undefined
          ? {
              managedRuntimeSetup: Effect.fn("ProviderLando.managedRuntimeSetup")(function* (
                progress: RuntimeSetupProgress,
              ) {
                if (family === "linux") {
                  yield* progress.run(
                    "prerequisites",
                    applyPrerequisiteHostChanges(setupOptions.hostChanges).pipe(
                      Effect.andThen(
                        Effect.suspend(() => {
                          const failure = classifyRootlessFailure(rootlessProbes.probe(), undefined, {
                            hasSystemd: hasHostSystemd(),
                          });
                          return failure === undefined ? Effect.void : Effect.fail(failure);
                        }),
                      ),
                    ),
                  );
                }
                yield* ensureEffectFor(progress, progress.runtimeBundleVersion, true);
                const setupScheduledHealth =
                  family === "linux" &&
                  runtimeRunDir !== undefined &&
                  providerPidPath !== undefined &&
                  runtimeSchedulesNativeHealth(progress.runtimeBundleVersion)
                    ? readRuntimePid(providerPidPath).pipe(
                        Effect.flatMap((pid) =>
                          pid === undefined
                            ? Effect.succeed(false)
                            : serviceSchedulesNativeHealth(
                                { runRoot: runtimeRunDir, pidPath: providerPidPath },
                                pid,
                                serviceRunner,
                              ),
                        ),
                      )
                    : Effect.succeed(false);
                if (smokeEnabled) {
                  // Setup can start a user manager and relaunch the runtime after bootstrap.
                  const smokeCapabilities =
                    managedCapabilities === undefined ? resolvedCapabilities : yield* managedCapabilities;
                  yield* progress.run(
                    "smoke",
                    Effect.scoped(
                      runSmokeReadinessProbe({
                        podmanApi,
                        resourceLimits:
                          smokeCapabilities.composeKnobs?.supported.includes("deploy.resources") === true,
                        // Judged on the runtime setup just installed and launched, which must
                        // also have acknowledged that it schedules checks.
                        scheduledHealth: yield* setupScheduledHealth,
                        ...(smokeRetryPolicy === undefined ? {} : { retryPolicy: smokeRetryPolicy }),
                      }),
                    ),
                  );
                }
              }),
            }
          : { readinessCheck: ensureEffect }),
        ...(eventService === undefined ? {} : { eventService }),
        ...(_catatonitPackage === undefined ? {} : { _catatonitPackage }),
      });
      yield* Ref.set(versionsRef, {
        ...(result.podmanVersion === undefined ? {} : { runtimeVersion: result.podmanVersion }),
        ...(result.runtimeBundleVersion === undefined ? {} : { bundleVersion: result.runtimeBundleVersion }),
      });
    }),
    getVersions: Ref.get(versionsRef).pipe(
      Effect.map(({ runtimeVersion, bundleVersion }) => ({
        provider: packageJson.version,
        ...(runtimeVersion === undefined ? {} : { runtime: runtimeVersion }),
        ...(bundleVersion === undefined ? {} : { bundle: bundleVersion }),
      })),
    ),
  };
};
