import { dirname } from "node:path";
import type {
  ManagedRuntimeBaseResolution,
  ManagedRuntimeDirSeams,
} from "@lando/container-runtime/podman/managed-runtime-base";
import { readManagedLinuxBundleInstall } from "@lando/container-runtime/podman/managed-status-io";
import { redactDetails, standaloneSecretsRedactor } from "@lando/container-runtime/redact";
import { IdleRuntimeGuard } from "@lando/container-runtime/runtime-provider";
import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import { type RetryPolicy, runProbe } from "@lando/sdk/probe";
import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";
import { storeErrorRemediation } from "@lando/state-store";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Duration, Effect, Exit } from "effect";
import { type EnsureManagedCatatonitOptions, ensureManagedCatatonit } from "./catatonit-provision.ts";
import { needsDelegatedRelaunch, verifyServicePlacement } from "./delegated-launch.ts";
import { type DelegatedScopeHost, delegatedLaunchEligibility } from "./delegated-scope.ts";
import { rejectIntelMacHost } from "./host-support.ts";
import { adoptHealthyRuntimeGeneration } from "./linux-runtime-generation.ts";
import {
  type LinuxRuntimeHealthDeps,
  linuxRuntimeHasOwnedService,
  linuxRuntimeIsHealthy,
  reapLegacyStaleRuntime,
  stopDiscoveredRuntimeProcesses,
  verifyReplacedServiceTransition,
} from "./linux-runtime-health.ts";
import { reapStaleLinuxRuntime } from "./linux-runtime-reaper.ts";
import type { MachineNetworkSync } from "./machine-network.ts";
import { validateManagedSocketPath } from "./managed-runtime-socket-path.ts";
import { runtimeSchedulesNativeHealth } from "./native-health-runtime.ts";
import { ensureManagedNft } from "./nft-provision.ts";
import {
  type PodmanServiceScope,
  type PodmanServiceSpec,
  type RuntimeLaunchError,
  buildPodmanServiceArgs,
  podmanServiceLogPath,
  readPodmanServiceLogTail,
} from "./podman-service-runner.ts";
import {
  type RootlessProbeResults,
  type RootlessProbes,
  classifyRootlessFailure,
  isXdgRuntimeDirFailure,
  makeSystemRootlessProbes,
} from "./rootless-preflight.ts";
import type { ArtifactDownload } from "./runtime-bundle.ts";
import { writeManagedRegistriesConf, writeManagedRuntimeContainersConf } from "./runtime-config.ts";
import { writeLaunchState } from "./runtime-launch-state.ts";
import {
  type LoadedRuntimeNetwork,
  type RuntimeNetwork,
  hasNetworkSettings,
  loadRuntimeNetwork,
  managedPodmanNetwork,
  registryMirrorsToml,
  writeCaBundle,
} from "./runtime-network.ts";
import {
  type PodmanMachineRunner,
  ensureMacOSPodmanMachine,
  ensureWindowsPodmanMachine,
  recordRecreatedMachine,
} from "./setup.ts";
import { recordedMachineCreatedAt } from "./setup-machine-ownership.ts";
import { WslUnresponsiveError } from "./windows-wsl-calls.ts";

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

export interface EnsureRuntimeDeps
  extends Omit<LinuxRuntimeHealthDeps, "privateRuntimeDir" | "network" | "configReadAt"> {
  /** Lando config's proxy, CAs, and mirrors, and when it was read. */
  readonly runtimeNetwork?: RuntimeNetwork;
  readonly privateRuntimeDir?: string | undefined;
  /** Invocation environment used to resolve the runtime base, matching rootless preflight. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runtimeDirSeams?: ManagedRuntimeDirSeams;
  readonly platform: HostPlatform;
  readonly arch?: string;
  readonly prepareNativeInit?: boolean;
  readonly runtimeBinDir?: string;
  readonly nftProvision?: {
    readonly download: ArtifactDownload;
    readonly cacheDir: string;
    readonly arch?: string;
  };
  readonly catatonitProvision?: EnsureManagedCatatonitOptions;
  readonly machineRunner?: PodmanMachineRunner;
  readonly machineNetwork?: MachineNetworkSync;
  /** Holds setup's record of the machine; absent when nothing records one. */
  readonly stateDir?: string;
  readonly rootlessProbes?: RootlessProbes;
  readonly readinessPolicy?: RetryPolicy;
  readonly withLaunchLock?: <A, E>(body: Effect.Effect<A, E>) => Effect.Effect<A, E | StateStoreError>;
  readonly terminationPolicy?: RetryPolicy;
  readonly admit?: Effect.Effect<void, ProviderUnavailableError>;
  readonly recordLaunch?: (
    pid: number,
    spec: PodmanServiceSpec,
  ) => Effect.Effect<void, ProviderUnavailableError>;
  /**
   * Host view for the delegated systemd user scope (Linux). Production always passes it; when it
   * is omitted the service launches undelegated and its placement is not observed.
   */
  readonly delegatedScope?: DelegatedScopeHost;
  readonly setupProgress?: {
    readonly helpers: (
      body: Effect.Effect<void, ProviderUnavailableError>,
    ) => Effect.Effect<void, ProviderUnavailableError>;
    readonly launch: (
      body: Effect.Effect<void, ProviderUnavailableError>,
    ) => Effect.Effect<void, ProviderUnavailableError>;
    readonly readiness: (
      body: Effect.Effect<void, ProviderUnavailableError>,
    ) => Effect.Effect<void, ProviderUnavailableError>;
  };
}

// ping() fails fast (connection refused) while podman is cold-starting, so the
// readiness budget must be wall-clock patience, not a small attempt count burned
// against instant refusals. A loaded CI runner can take tens of seconds to bring
// the socket up: poll twice a second for ~45s, with timeout as a per-probe cap.
const defaultRuntimeReadinessPolicy: RetryPolicy = {
  maxAttempts: 91,
  delay: Duration.millis(500),
  timeout: Duration.seconds(45),
};

const healthyMachinePolicy: RetryPolicy = {
  maxAttempts: 1,
  delay: Duration.millis(0),
  timeout: Duration.seconds(2),
};

const missingMachineRunnerError = (platform: "darwin" | "win32") =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: `Podman machine runner is required to ensure the Lando runtime on ${platform}.`,
    remediation: "Run `lando setup` with the bundled provider runtime available, then retry the command.",
  });

const writePidFile = (pidPath: string, pid: number): Effect.Effect<void, ProviderUnavailableError> =>
  Effect.tryPromise({
    try: () => writeFileAtomic(pidPath, String(pid), { mode: 0o600, ownerOnly: "best-effort" }),
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "Failed to write the Lando runtime service PID file.",
        remediation: "Verify the Lando runtime directory is writable, then rerun the command.",
        details: { pidPath },
        cause,
      }),
  });

const rootlessProbeSeams = (deps: Pick<EnsureRuntimeDeps, "runRoot" | "runtimeDirSeams">) => {
  const seams = deps.runtimeDirSeams;
  return {
    ...(seams?.fs === undefined ? {} : { fs: seams.fs }),
    ...(seams?.getuid === undefined ? {} : { getuid: seams.getuid }),
    ...(seams?.accountHost === undefined ? {} : { accountHost: seams.accountHost }),
    runtimeDirForProbe: dirname(deps.runRoot),
  };
};

const rootlessProbesFor = (deps: EnsureRuntimeDeps): RootlessProbes =>
  deps.rootlessProbes ??
  makeSystemRootlessProbes(deps.env ?? deps.runtimeDirSeams?.env ?? process.env, rootlessProbeSeams(deps));

const mapLaunchLockError = (
  deps: EnsureRuntimeDeps,
  cause: ProviderUnavailableError | StateStoreError,
): ProviderUnavailableError =>
  cause instanceof StateStoreError
    ? new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message:
          cause.reason === "newer-version"
            ? cause.message
            : "Failed to acquire the Lando runtime launch lock.",
        remediation: storeErrorRemediation(
          cause,
          "Wait for the current runtime launch to finish, then retry the command.",
        ),
        details: { runRoot: deps.runRoot },
        cause,
      })
    : cause;

interface InstalledRuntime {
  /** Version marker of the runtime installed in the runtime bin directory, read once per ensure. */
  readonly installedRuntimeVersion: string;
  readonly loadedNetwork?: LoadedRuntimeNetwork;
}

const launchRuntime = Effect.fn("ProviderLando.launchRuntime")(function* (
  deps: EnsureRuntimeDeps & LinuxRuntimeHealthDeps & InstalledRuntime,
  scope: PodmanServiceScope | undefined,
  resolution: ManagedRuntimeBaseResolution,
  probeResults: RootlessProbeResults | undefined,
): Effect.fn.Return<number, ProviderUnavailableError> {
  const spec = buildPodmanServiceArgs({
    podmanBin: deps.podmanBin,
    storageDir: deps.storageDir,
    runRoot: deps.runRoot,
    configDir: deps.configDir,
    socketPath: deps.socketPath,
    privateRuntimeDir: deps.privateRuntimeDir,
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.serviceHealthchecks === true ? { serviceHealthchecks: true } : {}),
    ...(deps.network === undefined ? {} : { network: deps.network }),
  });

  yield* writeCaBundle(deps.configDir, deps.loadedNetwork?.ca, deps.env ?? process.env);
  const mirrors = deps.loadedNetwork?.registryMirrors;
  yield* writeManagedRegistriesConf(
    deps.configDir,
    mirrors === undefined ? undefined : registryMirrorsToml(mirrors),
  );
  yield* deps.admit ?? Effect.void;
  const pid = yield* deps.serviceRunner.launch(spec, scope, resolution).pipe(
    Effect.catch((launchError: RuntimeLaunchError) => {
      const launchCause = launchError.cause;
      // Preparation failed before spawning with this operation's carried base resolution;
      // keep its rejection details instead of probing the host again.
      if (isXdgRuntimeDirFailure(launchCause)) return Effect.fail(launchError);
      const rootlessError = classifyRootlessFailure(
        probeResults ?? rootlessProbesFor(deps).probe(),
        launchError.stderr,
      );
      return Effect.fail(rootlessError ?? launchError);
    }),
  );

  const recordLaunch =
    deps.recordLaunch?.(pid, spec) ??
    writeLaunchState(
      deps.pidPath,
      pid,
      spec,
      deps.runtimeBundleVersion ?? deps.installedRuntimeVersion,
      deps.configReadAt,
    ).pipe(Effect.andThen(writePidFile(deps.pidPath, pid)));
  yield* recordLaunch.pipe(
    Effect.onExit((exit) => (Exit.isFailure(exit) ? deps.serviceRunner.terminate(pid) : Effect.void)),
  );
  return pid;
});

const verifyRuntimeReachable = (deps: EnsureRuntimeDeps): Effect.Effect<void, ProviderUnavailableError> =>
  runProbe(
    {
      id: "provider-lando-runtime-ready",
      policy: deps.readinessPolicy ?? defaultRuntimeReadinessPolicy,
    },
    hostPlatformFamily(deps.platform) === "win32"
      ? deps.podmanApi.ping.pipe(Effect.andThen(deps.podmanApi.info), Effect.asVoid)
      : deps.podmanApi.ping,
  ).pipe(
    Effect.flatMap((result) =>
      result.outcome === "green"
        ? Effect.void
        : readPodmanServiceLogTail(deps.socketPath).pipe(
            Effect.flatMap((stderr) =>
              Effect.fail(
                new ProviderUnavailableError({
                  providerId: "lando",
                  operation: "setup",
                  message:
                    hostPlatformFamily(deps.platform) === "win32"
                      ? `The Lando runtime service did not become reachable at ${deps.socketPath} after launch.`
                      : "The Lando runtime service did not become reachable after launch.",
                  remediation:
                    "Run `lando doctor` to inspect the runtime service, then rerun the command; run `lando setup` if the runtime is not installed.",
                  details: redactDetails(
                    {
                      attempts: result.attempts,
                      elapsedMs: result.elapsedMs,
                      ...(stderr === undefined ? {} : { stderr }),
                    },
                    hostSecretsRedactor(),
                  ),
                  cause: result.lastError,
                }),
              ),
            ),
          ),
    ),
    mapFailures((cause) =>
      cause instanceof ProviderUnavailableError
        ? cause
        : new ProviderUnavailableError({
            providerId: "lando",
            operation: "setup",
            message: "Failed to probe the Lando runtime service after launch.",
            remediation:
              "Run `lando doctor` to inspect the runtime service, then rerun the command; run `lando setup` if the runtime is not installed.",
            cause,
          }),
    ),
  );

const managedBundleNotInstalledError = (
  podmanBin: string,
  runtimeBinDir?: string,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: "The managed runtime bundle is not installed.",
    remediation: "Run `lando setup` to install the managed runtime.",
    details: runtimeBinDir === undefined ? { podmanBin } : { podmanBin, runtimeBinDir },
  });

const ensureLinuxRuntime = Effect.fn("ProviderLando.ensureLinuxRuntime")(function* (
  rawInput: EnsureRuntimeDeps,
): Effect.fn.Return<void, ProviderUnavailableError> {
  const socketPathError = validateManagedSocketPath(rawInput.socketPath);
  if (socketPathError !== undefined) return yield* Effect.fail(socketPathError);
  const eligibility =
    rawInput.delegatedScope === undefined
      ? undefined
      : delegatedLaunchEligibility(rawInput.platform, rawInput.delegatedScope);
  const scope: PodmanServiceScope | undefined =
    eligibility?.eligible === true
      ? { systemdRun: eligibility.systemdRun, userRuntimeDir: eligibility.userRuntimeDir }
      : undefined;
  const repair = Effect.gen(function* () {
    const guard = yield* IdleRuntimeGuard;
    if (guard && (yield* guard) === "running") return;
    // Resolve inside the launch lock, once: the transition guard, the spawn, and the launch
    // record must all use this resolution. An absent resolution is carried, never re-resolved.
    let resolution: ManagedRuntimeBaseResolution;
    let probeResults: RootlessProbeResults | undefined;
    if (rawInput.privateRuntimeDir === undefined) {
      // Carry the synchronous rootless preflight's resolution into launch and error
      // classification instead of proving the base a second time.
      probeResults = rootlessProbesFor(rawInput).probe();
      resolution = probeResults.xdgRuntimeDir;
    } else {
      resolution = { privateRuntimeDir: rawInput.privateRuntimeDir, base: undefined, rejected: [] };
    }
    const input: EnsureRuntimeDeps & LinuxRuntimeHealthDeps = {
      ...rawInput,
      privateRuntimeDir: resolution.privateRuntimeDir,
    };
    const installedRuntimeBinDir =
      input.runtimeBinDir ?? (input.podmanBin.includes("/") ? dirname(input.podmanBin) : undefined);
    if (installedRuntimeBinDir === undefined) {
      return yield* Effect.fail(managedBundleNotInstalledError(input.podmanBin));
    }
    const install = yield* Effect.tryPromise({
      try: () => readManagedLinuxBundleInstall(installedRuntimeBinDir, input.podmanBin),
      catch: (cause) =>
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "setup",
          message: "The managed runtime installation could not be inspected.",
          remediation: "Restore read access to the managed runtime files or rerun `lando setup`.",
          details: { podmanBin: input.podmanBin, runtimeBinDir: installedRuntimeBinDir },
          cause,
        }),
    });
    if (!install.installed) {
      return yield* Effect.fail(managedBundleNotInstalledError(input.podmanBin, installedRuntimeBinDir));
    }
    // Every owned launch records the installed version, and only a scheduler-bearing runtime opts
    // its service in. An older runtime's launch identity stays unchanged, so it is never relaunched.
    const installedRuntimeVersion = install.version;
    const serviceHealthchecks = runtimeSchedulesNativeHealth(installedRuntimeVersion);
    const { runtimeNetwork } = input;
    const loadedNetwork =
      runtimeNetwork !== undefined && hasNetworkSettings(runtimeNetwork.settings)
        ? yield* loadRuntimeNetwork(runtimeNetwork.settings)
        : undefined;
    const deps: EnsureRuntimeDeps & LinuxRuntimeHealthDeps & InstalledRuntime = {
      ...input,
      installedRuntimeVersion,
      serviceHealthchecks,
      ...(runtimeNetwork === undefined ? {} : { configReadAt: runtimeNetwork.settings.configReadAt }),
      ...(runtimeNetwork === undefined || loadedNetwork === undefined
        ? {}
        : {
            loadedNetwork,
            network: managedPodmanNetwork(yield* runtimeNetwork.digestKey, input.configDir, loadedNetwork),
          }),
    };
    const helpers = Effect.gen(function* () {
      if (deps.catatonitProvision !== undefined) {
        yield* ensureManagedCatatonit(deps.catatonitProvision);
      }
      const runtimeBinDir = deps.runtimeBinDir ?? deps.catatonitProvision?.runtimeBinDir;
      if (runtimeBinDir !== undefined) {
        yield* writeManagedRuntimeContainersConf({
          runtimeBinDir,
          runtimeConfigDir: deps.configDir,
          serviceHealthchecks,
        });
      }
      if (deps.nftProvision !== undefined) {
        const runtimeBinDir = deps.podmanBin.includes("/")
          ? deps.podmanBin.slice(0, deps.podmanBin.lastIndexOf("/"))
          : undefined;
        if (runtimeBinDir !== undefined) {
          yield* ensureManagedNft({
            runtimeBinDir,
            download: deps.nftProvision.download,
            cacheDir: deps.nftProvision.cacheDir,
            platform: deps.platform,
            arch: deps.nftProvision.arch ?? process.arch,
          });
        }
      }
    });
    yield* deps.setupProgress?.helpers(helpers) ?? helpers;
    if ((yield* linuxRuntimeIsHealthy(deps)) && !(yield* needsDelegatedRelaunch(deps, scope))) {
      const adopted =
        deps.generationStore === undefined
          ? true
          : yield* adoptHealthyRuntimeGeneration({
              storageDir: deps.storageDir,
              runRoot: deps.runRoot,
              configDir: deps.configDir,
              socketPath: deps.socketPath,
              pidPath: deps.pidPath,
              generationStore: deps.generationStore,
              ...(deps.bootIdReader === undefined ? {} : { bootIdReader: deps.bootIdReader }),
              ...(deps.pidNamespaceReader === undefined
                ? {}
                : { pidNamespaceReader: deps.pidNamespaceReader }),
              ...(deps.filesystem === undefined ? {} : { filesystem: deps.filesystem }),
            });
      if (adopted) {
        yield* deps.setupProgress?.launch(Effect.void) ?? Effect.void;
        yield* deps.setupProgress?.readiness(Effect.void) ?? Effect.void;
        return;
      }
    }
    yield* verifyReplacedServiceTransition(deps);
    if (deps.generationStore === undefined) {
      yield* stopDiscoveredRuntimeProcesses(deps);
      yield* reapLegacyStaleRuntime(deps);
    } else {
      if (yield* linuxRuntimeHasOwnedService(deps)) {
        yield* adoptHealthyRuntimeGeneration({
          ...deps,
          generationStore: deps.generationStore,
        });
      }
      yield* reapStaleLinuxRuntime({
        serviceRunner: deps.serviceRunner,
        podmanBin: deps.podmanBin,
        storageDir: deps.storageDir,
        runRoot: deps.runRoot,
        configDir: deps.configDir,
        socketPath: deps.socketPath,
        pidPath: deps.pidPath,
        generationStore: deps.generationStore,
        privateRuntimeDir: deps.privateRuntimeDir,
        ...(deps.bootIdReader === undefined ? {} : { bootIdReader: deps.bootIdReader }),
        ...(deps.pidNamespaceReader === undefined ? {} : { pidNamespaceReader: deps.pidNamespaceReader }),
        ...(deps.filesystem === undefined ? {} : { filesystem: deps.filesystem }),
        ...(deps.terminationPolicy === undefined ? {} : { terminationPolicy: deps.terminationPolicy }),
      });
    }
    let launchedPid: number | undefined;
    const launch = launchRuntime(deps, scope, resolution, probeResults).pipe(
      Effect.tap((pid) =>
        Effect.sync(() => {
          launchedPid = pid;
        }),
      ),
      Effect.asVoid,
    );
    yield* deps.setupProgress?.launch(launch) ?? launch;
    const earlyExit =
      launchedPid === undefined
        ? undefined
        : deps.serviceRunner.waitForExit?.(launchedPid).pipe(
            Effect.flatMap((exitCode) =>
              readPodmanServiceLogTail(deps.socketPath).pipe(
                Effect.flatMap((stderr) => {
                  const classified = classifyRootlessFailure(
                    probeResults ?? rootlessProbesFor(deps).probe(),
                    stderr,
                  );
                  const logPath = podmanServiceLogPath(deps.socketPath);
                  return Effect.fail(
                    new ProviderUnavailableError({
                      providerId: "lando",
                      operation: "setup",
                      message:
                        classified?.message ??
                        `The managed Podman service exited before becoming ready (exit ${exitCode}).`,
                      remediation: `${classified?.remediation ?? "Check the managed Podman startup failure."} Inspect ${logPath}, then rerun the command.`,
                      details: redactDetails(
                        {
                          exitCode,
                          logPath,
                          stderr,
                          ...(classified === undefined ? {} : { prerequisite: classified.prerequisite }),
                          ...(classified?.candidates === undefined
                            ? {}
                            : { candidates: classified.candidates }),
                        },
                        hostSecretsRedactor(),
                      ),
                    }),
                  );
                }),
              ),
            ),
          );
    const reachable =
      earlyExit === undefined
        ? verifyRuntimeReachable(deps)
        : Effect.raceFirst(verifyRuntimeReachable(deps), earlyExit);
    // Ready means the launcher has exec'd into Podman, so the observed cgroup is the service's own.
    const readiness =
      launchedPid === undefined || deps.delegatedScope === undefined
        ? reachable
        : reachable.pipe(
            Effect.andThen(
              verifyServicePlacement(deps, { host: deps.delegatedScope, pid: launchedPid, scope }),
            ),
          );
    yield* deps.setupProgress?.readiness(readiness) ?? readiness;
  });
  const launchAndReadiness = (rawInput.withLaunchLock?.(repair) ?? repair).pipe(
    mapFailures((cause) => mapLaunchLockError(rawInput, cause)),
  );
  yield* launchAndReadiness;
});

const ensureMachineRuntime = (
  deps: EnsureRuntimeDeps,
  machine: PodmanMachineRunner,
  launchMachine: Effect.Effect<void, ProviderUnavailableError>,
): Effect.Effect<void, ProviderUnavailableError> => {
  const healthy = runProbe(
    { id: "provider-lando-machine-healthy", policy: healthyMachinePolicy },
    hostPlatformFamily(deps.platform) === "win32"
      ? deps.podmanApi.ping.pipe(Effect.andThen(deps.podmanApi.info), Effect.asVoid)
      : deps.podmanApi.ping,
  ).pipe(
    Effect.flatMap((result) =>
      result.outcome === "green"
        ? machine.inspect.pipe(Effect.map((status) => status === "running"))
        : Effect.succeed(false),
    ),
    // Launching cannot help while WSL is not answering, and its error would hide the reason.
    Effect.catch((error) =>
      error instanceof WslUnresponsiveError ? Effect.fail(error) : Effect.succeed(false),
    ),
  );
  const completeProgress = Effect.gen(function* () {
    if (deps.prepareNativeInit === true) yield* machine.verifyNativeInit ?? Effect.void;
    yield* deps.setupProgress?.launch(Effect.void) ?? Effect.void;
    yield* deps.setupProgress?.readiness(Effect.void) ?? Effect.void;
  });
  const launchAndReadiness = Effect.gen(function* () {
    if (yield* healthy) {
      yield* completeProgress;
      return;
    }
    const guard = yield* IdleRuntimeGuard;
    if (guard && (yield* guard) === "running") return;
    yield* deps.setupProgress?.launch(launchMachine) ?? launchMachine;
    const readiness = verifyRuntimeReachable(deps);
    yield* deps.setupProgress?.readiness(readiness) ?? readiness;
  });
  const withLock = <A>(body: Effect.Effect<A, ProviderUnavailableError>) =>
    (deps.withLaunchLock?.(body) ?? body).pipe(mapFailures((cause) => mapLaunchLockError(deps, cause)));
  const syncNetwork =
    deps.machineNetwork === undefined || machine.createdAt === undefined
      ? Effect.void
      : deps.machineNetwork({ createdAt: machine.createdAt, withLock });
  return healthy.pipe(
    Effect.flatMap((ready) => (ready ? completeProgress : withLock(launchAndReadiness))),
    Effect.andThen(syncNetwork),
  );
};

export const ensureRuntime = Effect.fn("ProviderLando.ensureRuntime")(function* (
  deps: EnsureRuntimeDeps,
): Effect.fn.Return<void, ProviderUnavailableError> {
  yield* rejectIntelMacHost(deps.platform, deps.arch);
  const family = hostPlatformFamily(deps.platform);
  if (family === "darwin" || family === "win32") {
    const runner = deps.machineRunner;
    if (runner === undefined) return yield* Effect.fail(missingMachineRunnerError(family));
    // Even after a successful status check the machine can disappear before ensureMachine inspects it.
    const inspect = (yield* IdleRuntimeGuard)
      ? runner.inspect.pipe(
          Effect.filterOrFail(
            (state) => state === "stopped",
            () =>
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "ensureReady",
                message: "The recording machine is no longer stopped or is missing.",
                remediation: "Reconnect the original machine and review `lando apps:gc` again.",
              }),
          ),
        )
      : runner.inspect;
    const ensureMachine = family === "darwin" ? ensureMacOSPodmanMachine : ensureWindowsPodmanMachine;
    // Only a machine that does not answer gets here, so a socket whose activation was cut off is tried again.
    const activateApiSocket = Effect.fnUntraced(function* (createdNow: boolean) {
      if (runner.activateApiSocket === undefined) return;
      const createdAt =
        createdNow || deps.stateDir === undefined
          ? undefined
          : yield* recordedMachineCreatedAt(deps.stateDir);
      // The name could belong to a machine someone made after removing Lando's.
      const recorded =
        createdAt !== undefined && runner.createdAt !== undefined && (yield* runner.createdAt) === createdAt;
      if (createdNow || recorded) yield* runner.activateApiSocket;
    });
    return yield* ensureMachineRuntime(
      deps,
      runner,
      ensureMachine(
        { ...runner, inspect, ...(deps.prepareNativeInit === true ? {} : { verifyNativeInit: Effect.void }) },
        undefined,
        deps.stateDir === undefined ? Effect.void : recordRecreatedMachine(deps.stateDir, runner),
      ).pipe(Effect.flatMap(({ createdByLando }) => activateApiSocket(createdByLando))),
    );
  }

  return yield* ensureLinuxRuntime(deps);
});
