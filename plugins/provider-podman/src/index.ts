/**
 * `@lando/provider-podman` — opt-in RuntimeProvider for a user-installed
 * Podman socket.
 *
 * This plugin does NOT manage a private Podman machine. It targets an existing
 * user-installed rootless Podman (Linux) or a Podman Desktop machine on macOS /
 * Windows.
 *
 * Wire format reuses the provider-neutral Podman REST API client and lifecycle
 * operations from `@lando/container-runtime`.
 */

import { readFile } from "node:fs/promises";
import {
  type HostProxyContainerTarget,
  buildProviderCapabilities,
  engineInfoArchitecture,
  engineInfoRootless,
  hostProxyCapabilities,
  hostProxyContainerTargets,
  podmanAmd64Registration,
} from "@lando/container-runtime/capabilities";
import {
  assembleContainerRuntimeProvider,
  makeAppliedPlanServiceList,
} from "@lando/container-runtime/container-provider";
import { libpodPullDialect, libpodWaitDialect } from "@lando/container-runtime/dialect";
import type { PodmanApiClient, ProviderErrorContext } from "@lando/container-runtime/engine-api";
import { isEngineSilent } from "@lando/container-runtime/engine-liveness";
import type { ResolveContainerHelper } from "@lando/container-runtime/log-source-binding";
import { makePodmanApiClient as makeRuntimePodmanApiClient } from "@lando/container-runtime/podman/api-client";
import { type BringUpOptions, podmanVolumeCreationLabels } from "@lando/container-runtime/podman/bring-up";
import { composeKnobsForDialect } from "@lando/container-runtime/podman/compose-knobs";
import { getContainerDiedEvents as getRuntimeContainerDiedEvents } from "@lando/container-runtime/podman/container-events";
import { crunExecAdvisory } from "@lando/container-runtime/podman/crun-exec-oom-score-adj";
import type { MachineSshBridgeHost } from "@lando/container-runtime/podman/machine-ssh-bridge";
import {
  podmanDoctor,
  podmanSocketAccess,
  podmanSocketUnavailable,
} from "@lando/container-runtime/podman/socket-guidance";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
import {
  MINIMUM_PODMAN_VERSION,
  podmanVersionMeetsFloor,
} from "@lando/container-runtime/podman/version-floor";
import {
  makeResourceOwnershipStore,
  noPlanErrorFactory,
  providerHostInputs,
} from "@lando/container-runtime/provider-assembly";
import { preflightRecordedPurge } from "@lando/container-runtime/purge-placement";
import {
  redactDetails,
  redactString,
  redactorFor,
  runtimeDiagnosticContext,
  standaloneSecretsRedactor,
} from "@lando/container-runtime/redact";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type ProviderCapabilityError,
  ProviderInternalError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import type { LogFileAccess } from "@lando/sdk/log-follow";
import {
  type PluginDoctorCheckContribution,
  type PluginDoctorReport,
  type PluginStateStore,
  definePlugin,
} from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type HostPlatform,
  PluginManifest,
  type ProviderCapabilities,
  ProviderId,
  hostPlatformFamily,
} from "@lando/sdk/schema";
import { AppPlanSanitizer, RuntimeProvider, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import packageJson from "../package.json";

import {
  listAppliedPlans,
  loadAppliedPlanStrict,
  persistAppliedPlan,
  pruneAppliedPlan,
  removeAppliedPlan,
} from "./applied-state.ts";
import { resolvePodmanAgentBridge } from "./machine-bridge.ts";
import { providerLandoSetupStatePath } from "./provider-lando-state.ts";

export const PLUGIN_NAME = "@lando/provider-podman" as const;

const PROVIDER_ID = "podman";
const providerIdBranded = ProviderId.make(PROVIDER_ID);
const PODMAN_CTX_BASE = {
  providerId: "podman",
  remediation: podmanDoctor,
  pullNetworkRemediation:
    "Podman could not make a trusted connection to the registry. Your Podman pulls with its own proxy, certificate, and mirror settings, not Lando's. Set the proxy in the environment of the Podman service, add certificates under `/etc/containers/certs.d`, and set mirrors in `/etc/containers/registries.conf`. With a Podman machine, change them inside the machine. Restart Podman, then retry.",
  socketAccessRemediation: podmanSocketAccess,
} as const;

const unreachablePodman = (error: ProviderUnavailableError) =>
  new ProviderUnavailableError({
    providerId: error.providerId,
    operation: "getStatus",
    message: error.message,
    remediation:
      "Start the Podman API service, verify access to the configured Podman socket, then retry the command.",
    cause: error,
  });

const podmanContextForEnv = (env: ProviderErrorContext["env"]): ProviderErrorContext => ({
  ...PODMAN_CTX_BASE,
  env,
  redactor: standaloneSecretsRedactor(env),
});

const hostSecretsRedactor = () => standaloneSecretsRedactor({ ...process.env });

export const getContainerDiedEvents = (
  api: PodmanApiClient,
  ctx: ProviderErrorContext = podmanContextForEnv({ ...process.env }),
) => getRuntimeContainerDiedEvents(api, { ctx });

type RuntimeProviderWithContainerEvents = RuntimeProviderShape & {
  readonly getContainerDiedEvents: ReturnType<typeof getContainerDiedEvents>;
};

/**
 * Tagged subclass of `ProviderUnavailableError` raised when this provider
 * would talk to the same Podman socket already owned by `@lando/provider-lando`'s
 * recorded setup. The user must choose one provider explicitly to resolve the
 * ambiguity.
 */
export class ProviderLandoConflictError extends ProviderUnavailableError {
  constructor(args: {
    readonly socketPath: string;
    readonly providerLandoStatePath: string;
    readonly cause?: unknown;
  }) {
    super({
      providerId: PROVIDER_ID,
      operation: "select",
      message: `provider-podman would use the Podman socket "${args.socketPath}", which is already managed by @lando/provider-lando (setup recorded at ${args.providerLandoStatePath}).`,
      remediation:
        "Choose one provider explicitly. Run `lando setup --provider=podman` to switch to the user-installed Podman, or `lando setup --provider=lando` to keep the Lando-managed runtime. Alternatively, set `provider:` in your Landofile.",
      details: {
        socketPath: args.socketPath,
        providerLandoStatePath: args.providerLandoStatePath,
      },
      ...(args.cause === undefined ? {} : { cause: args.cause }),
    });
  }
}

export class InvalidPodmanMachineNameError extends ProviderUnavailableError {
  constructor(machineName: string) {
    super({
      providerId: PROVIDER_ID,
      operation: "select",
      message: `Invalid Podman machine name "${machineName}".`,
      remediation:
        "Set LANDO_PODMAN_MACHINE or PODMAN_MACHINE_NAME to a Podman Desktop machine name containing only letters, numbers, dots, underscores, and hyphens, starting with a letter or number.",
      details: { machineName, pattern: VALID_MACHINE_NAME.source },
    });
  }
}

export interface ResolvePodmanSocketOptions {
  readonly socketPath?: string;
  readonly platform?: HostPlatform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const stripUnixPrefix = (value: string): string =>
  value.startsWith("unix://") ? value.slice("unix://".length) : value;

const linuxRootlessRuntimeDir = (env: Readonly<Record<string, string | undefined>>): string => {
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR;
  if (xdgRuntimeDir !== undefined && xdgRuntimeDir.length > 0) return xdgRuntimeDir.replace(/\/+$/u, "");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `/run/user/${uid}`;
};

const DEFAULT_PODMAN_DESKTOP_MACHINE = "podman-machine-default" as const;
const VALID_MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/**
 * Resolve the Podman Desktop machine name. Precedence:
 * `LANDO_PODMAN_MACHINE` > `PODMAN_MACHINE_NAME` > `podman-machine-default`.
 *
 * The default `podman-machine-default` matches Podman Desktop on macOS/Windows
 * (and the upstream `podman machine init` default). Overrides allow users with
 * non-default machine names (e.g. `podman-machine-default-root` for rootful)
 * to opt in without editing source.
 */
export const resolvePodmanDesktopMachine = (env: Readonly<Record<string, string | undefined>>): string => {
  const candidate = env.LANDO_PODMAN_MACHINE ?? env.PODMAN_MACHINE_NAME;
  if (candidate === undefined || candidate.length === 0) return DEFAULT_PODMAN_DESKTOP_MACHINE;
  if (!VALID_MACHINE_NAME.test(candidate)) {
    throw new InvalidPodmanMachineNameError(candidate);
  }
  return candidate;
};

const MACHINE_NOT_RUNNING_PATTERNS = [
  /ENOENT/i,
  /ECONNREFUSED/i,
  /no such file/i,
  /connection refused/i,
  /cannot connect/i,
  /could not connect/i,
  /Unable to connect/i,
  /podman.*not\s+running/i,
  /machine.*not\s+running/i,
  /Connect to .* failed/i,
  /pipe.*not\s+found/i,
  /pipe not exist/i,
  /not\s+reachable/i,
  /socket.*not\s+found/i,
];

const isLikelyMachineNotRunning = (cause: unknown): boolean => {
  if (cause === undefined || cause === null) return false;
  if (typeof cause === "string") return MACHINE_NOT_RUNNING_PATTERNS.some((re) => re.test(cause));
  if (typeof cause !== "object") return false;
  const record = cause as Record<string, unknown>;
  for (const key of ["message", "stderr", "code"]) {
    const value = record[key];
    if (typeof value === "string" && MACHINE_NOT_RUNNING_PATTERNS.some((re) => re.test(value))) return true;
  }
  if ("cause" in record) return isLikelyMachineNotRunning(record.cause);
  return false;
};

const macosPodmanDesktopSocket = (home: string, machineName: string): string =>
  `${home.replace(/\/+$/u, "")}/.local/share/containers/podman/machine/${machineName}/podman.sock`;

const windowsPodmanDesktopSocket = (machineName: string): string => `npipe://./pipe/${machineName}`;

export interface DiscoverPodmanDesktopSocketsOptions {
  readonly platform: HostPlatform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Enumerate Podman Desktop socket candidates for the given platform/env.
 *
 * Returns the user-overridden machine first (when LANDO_PODMAN_MACHINE /
 * PODMAN_MACHINE_NAME is set) and the default `podman-machine-default`
 * second when those differ, so callers can probe both before erroring.
 * Linux returns `[]` because the rootless Podman socket lives at
 * `$XDG_RUNTIME_DIR/podman/podman.sock` and is covered by `resolvePodmanSocket`.
 */
export const discoverPodmanDesktopSockets = (
  options: DiscoverPodmanDesktopSocketsOptions,
): ReadonlyArray<string> => {
  const family = hostPlatformFamily(options.platform);
  const env = options.env ?? process.env;
  if (family === "linux") return [];

  if (family === "darwin") {
    const home = env.HOME;
    if (home === undefined || home.length === 0) return [];
    const overrideMachine = resolvePodmanDesktopMachine(env);
    const machines: ReadonlyArray<string> =
      overrideMachine === DEFAULT_PODMAN_DESKTOP_MACHINE
        ? [DEFAULT_PODMAN_DESKTOP_MACHINE]
        : [overrideMachine, DEFAULT_PODMAN_DESKTOP_MACHINE];
    return machines.map((machine) => macosPodmanDesktopSocket(home, machine));
  }

  const overrideMachine = resolvePodmanDesktopMachine(env);
  const machines: ReadonlyArray<string> =
    overrideMachine === DEFAULT_PODMAN_DESKTOP_MACHINE
      ? [DEFAULT_PODMAN_DESKTOP_MACHINE]
      : [overrideMachine, DEFAULT_PODMAN_DESKTOP_MACHINE];
  return machines.map((machine) => windowsPodmanDesktopSocket(machine));
};

const defaultPodmanSocket = (
  platform: HostPlatform,
  env: Readonly<Record<string, string | undefined>>,
): string => {
  const family = hostPlatformFamily(platform);
  if (family === "linux") {
    return `${linuxRootlessRuntimeDir(env)}/podman/podman.sock`;
  }
  if (family === "darwin") {
    return discoverPodmanDesktopSockets({ platform, env })[0] ?? "/var/run/podman/podman.sock";
  }
  return windowsPodmanDesktopSocket(resolvePodmanDesktopMachine(env));
};

/**
 * Resolve the Podman socket path following the discovery precedence:
 *
 * 1. Explicit `socketPath` option.
 * 2. `LANDO_TEST_PODMAN_SOCKET` env.
 * 3. `DOCKER_HOST` env override (Podman's libpod is Docker-Engine-API-compatible).
 * 4. Platform default (`$XDG_RUNTIME_DIR/podman/podman.sock` on Linux).
 */
export const resolvePodmanSocket = (options: ResolvePodmanSocketOptions): string => {
  const env = options.env ?? process.env;
  if (options.socketPath !== undefined) return options.socketPath;
  if (env.LANDO_TEST_PODMAN_SOCKET !== undefined) return env.LANDO_TEST_PODMAN_SOCKET;
  if (env.DOCKER_HOST !== undefined) return stripUnixPrefix(env.DOCKER_HOST);
  if (options.platform === undefined) {
    throw new ProviderUnavailableError({
      providerId: PROVIDER_ID,
      operation: "select",
      message: "provider-podman socket resolution requires the resolved host platform.",
      remediation:
        "Pass the resolved host platform to resolvePodmanSocket, or supply an explicit socketPath.",
    });
  }
  return defaultPodmanSocket(options.platform, env);
};

const bindMountPerformanceForPlatform = (
  platform: HostPlatform,
): ProviderCapabilities["bindMountPerformance"] => {
  const family = hostPlatformFamily(platform);
  return family === "linux" ? "native" : "slow";
};

/**
 * Capability matrix for the user-installed Podman provider.
 *
 * Linux: `bindMountPerformance: "native"` because we talk straight to the
 * rootless Podman socket (no VM mediation).
 * macOS / Windows: `"slow"` because the user's Podman runs inside a managed
 * Podman Desktop VM.
 */
export const podmanCapabilitiesForPlatform = (
  platform: HostPlatform,
  containerTargets: ReadonlyArray<HostProxyContainerTarget> = [],
  rootless = true,
): ProviderCapabilities => {
  const family = hostPlatformFamily(platform);
  // Rootless Podman on a Linux host maps one container id to the host user.
  // A rootful engine writes real host ids, so it renumbers a catalog project
  // user to them during the image build. The VM-backed desktop engines expose
  // neither fact to the guest.
  const projectUserMapping =
    family !== "linux"
      ? ("unsupported" as const)
      : rootless
        ? ("userns-keep-id" as const)
        : ("image-renumber" as const);
  const bindOwnership =
    family !== "linux"
      ? ("unknown" as const)
      : rootless
        ? ("root-is-host-user" as const)
        : ("host-ids" as const);
  return buildProviderCapabilities({
    bindMounts: true,
    // Stock Podman schedules checks through systemd timers. Offline, Lando assumes the usual systemd
    // user session; live introspection narrows this to what the engine reports (`podmanServiceHealth`).
    serviceHealth: "native",
    artifactBuild: true,
    artifactPull: true,
    bindMountPerformance: bindMountPerformanceForPlatform(platform),
    serializesVolumeCopyUp: true,
    volumeSnapshot: "none",
    dataRootResources: true,
    volumeSubpath: true,
    serviceFileCopy: "native",
    artifactExport: true,
    artifactImport: true,
    ephemeralMounts: true,
    tlsCertificates: "none",
    rootless,
    projectUserMapping,
    bindOwnership,
    composeSpec: "native",
    composeKnobs: { supported: composeKnobsForDialect("libpod") },
    buildSecrets: true,
    secretFiles: "any-root",
    composeServiceFields: { supported: ["labels", "configs"] },
    authoredNetworks: true,
    appNetworkAttach: true,
    composeProjectFields: { supported: ["configs"] },
    providerExtensions: [],
    hostProxy: hostProxyCapabilities(platform, containerTargets, "host.containers.internal"),
    ...(hostPlatformFamily(platform) === "linux"
      ? { agentSocket: { delivery: "bind-directory" as const } }
      : {}),
  });
};

export const linuxPodmanCapabilities: ProviderCapabilities = podmanCapabilitiesForPlatform("linux");
export const macosPodmanCapabilities: ProviderCapabilities = podmanCapabilitiesForPlatform("darwin");
export const windowsPodmanCapabilities: ProviderCapabilities = podmanCapabilitiesForPlatform("win32");

/**
 * Who schedules native healthchecks on a live Podman. Stock Podman arms each check as a systemd
 * timer, and an engine that manages cgroups without systemd (`cgroupfs`, or a response that does
 * not say) has no timers, so nothing runs the checks.
 */
const podmanServiceHealth = (info: unknown): ProviderCapabilities["serviceHealth"] => {
  const host = typeof info === "object" && info !== null && "host" in info ? info.host : undefined;
  const cgroupManager =
    typeof host === "object" && host !== null && "cgroupManager" in host ? host.cgroupManager : undefined;
  return cgroupManager === "systemd" ? "native" : "none";
};

interface ProviderLandoSetupState {
  readonly podmanVersion?: string;
  readonly runtimeBundleVersion?: string;
  readonly runtimeBundleSha256?: string;
  readonly socketPath?: string;
}

export class ProviderLandoStateError extends ProviderUnavailableError {
  constructor(args: { readonly providerLandoStatePath: string; readonly cause?: unknown }) {
    super({
      providerId: PROVIDER_ID,
      operation: "select",
      message: `Unable to read @lando/provider-lando setup state at ${args.providerLandoStatePath}.`,
      remediation:
        "Repair or remove the provider-lando setup state, then rerun `lando setup --provider=podman`.",
      details: { providerLandoStatePath: args.providerLandoStatePath },
      ...(args.cause === undefined ? {} : { cause: args.cause }),
    });
  }
}

export class UnsupportedPodmanSocketError extends ProviderUnavailableError {
  constructor(socketPath: string, redactor = hostSecretsRedactor()) {
    super({
      providerId: PROVIDER_ID,
      operation: "select",
      message:
        "provider-podman currently supports local Unix sockets and Windows Podman Desktop named pipes only.",
      remediation:
        "Set DOCKER_HOST to a unix:// Podman socket, unset it to use the platform default, or on Windows use the Podman Desktop npipe://./pipe/<machine> socket.",
      details: { socketPath: redactString(socketPath, redactor) },
    });
  }
}

export class PodmanMachineNotRunningError extends ProviderUnavailableError {
  constructor(args: {
    readonly platform: "darwin" | "win32";
    readonly machineName: string;
    readonly socketPath: string;
    readonly cause?: unknown;
  }) {
    const startCommand = `podman machine start ${args.machineName}`;
    const desktopApp = args.platform === "darwin" ? "Podman Desktop on macOS" : "Podman Desktop on Windows";
    super({
      providerId: PROVIDER_ID,
      operation: "machine",
      message: `Podman machine "${args.machineName}" is not running at "${args.socketPath}".`,
      remediation: `Open ${desktopApp} and start the "${args.machineName}" machine, or run \`${startCommand}\`. If you use a non-default machine name, set LANDO_PODMAN_MACHINE to the correct name.`,
      details: { socketPath: args.socketPath, machineName: args.machineName, platform: args.platform },
      ...(args.cause === undefined ? {} : { cause: args.cause }),
    });
  }
}

const readProviderLandoSetupState = async (
  stateDir: string,
): Promise<{ readonly path: string; readonly state: ProviderLandoSetupState } | undefined> => {
  const path = providerLandoSetupStatePath(stateDir);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object") {
      throw new ProviderLandoStateError({ providerLandoStatePath: path });
    }
    if ("socketPath" in parsed && parsed.socketPath !== undefined && typeof parsed.socketPath !== "string") {
      throw new ProviderLandoStateError({ providerLandoStatePath: path });
    }
    return { path, state: parsed as ProviderLandoSetupState };
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    if (cause instanceof ProviderLandoStateError) throw cause;
    throw new ProviderLandoStateError({ providerLandoStatePath: path, cause });
  }
};

const normalizeSocketPath = (value: string): string => stripUnixPrefix(value).replace(/\/+$/u, "");

/**
 * Default conflict detector: reads `<stateDir>/provider-lando/setup-state.json`
 * and fails with `ProviderLandoConflictError` if its recorded `socketPath`
 * matches the socket this provider would target.
 *
 * `stateDir` here is the *root* state directory passed to the registry
 * (typically `<userDataRoot>/providers`), not `provider-lando`'s subdirectory.
 */
export const detectProviderLandoConflict = (
  stateDir: string,
  socketPath: string,
): Effect.Effect<void, ProviderLandoConflictError | ProviderLandoStateError> =>
  Effect.tryPromise({
    try: () => readProviderLandoSetupState(stateDir),
    catch: (cause) => cause as ProviderLandoStateError,
  }).pipe(
    Effect.flatMap((record) => {
      if (record === undefined) return Effect.void;
      const recordedSocket = record.state.socketPath;
      if (recordedSocket === undefined || recordedSocket.length === 0) return Effect.void;
      if (normalizeSocketPath(recordedSocket) !== normalizeSocketPath(socketPath)) return Effect.void;
      return Effect.fail(
        new ProviderLandoConflictError({
          socketPath,
          providerLandoStatePath: record.path,
        }),
      );
    }),
  );

const noConflict = (): Effect.Effect<void, ProviderLandoConflictError | ProviderLandoStateError> =>
  Effect.void;

const unsupportedSocket = (
  platform: HostPlatform,
  socketPath: string,
  redactor: ReturnType<typeof redactorFor>,
): UnsupportedPodmanSocketError | undefined => {
  const family = hostPlatformFamily(platform);
  if (
    socketPath.includes("://") &&
    !socketPath.startsWith("unix://") &&
    !(family === "win32" && socketPath.startsWith("npipe:"))
  ) {
    return new UnsupportedPodmanSocketError(socketPath, redactor);
  }
  return undefined;
};

export const makePodmanApiClient = (socketPath: string): PodmanApiClient =>
  makeRuntimePodmanApiClient(socketPath, podmanContextForEnv({ ...process.env }));

export interface ProviderLayerOptions {
  readonly agentBridgeHost?: MachineSshBridgeHost;
  /** Lando user-data root; file-mode bind copies live beneath it. */
  readonly userDataRoot?: string;
  /** File-mode bind staging root without enabling data-root ownership scoping (used by SDK contract harnesses). */
  readonly fileModeStagingRoot?: string;
  readonly podmanApi?: PodmanApiClient;
  readonly podmanApiFactory?: (socketPath: string) => PodmanApiClient;
  readonly socketPath?: string;
  readonly platform?: HostPlatform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * State directory under which `provider-lando/setup-state.json` is read for
   * conflict detection. Typically `<userDataRoot>/providers`.
   */
  readonly stateDir?: string;
  readonly appliedPlanState?: PluginStateStore;
  /**
   * Overrides the default file-based conflict detector. Tests use this seam
   * to assert that the conflict-detection branch can be bypassed safely.
   */
  readonly conflictDetector?: (
    socketPath: string,
  ) => Effect.Effect<void, ProviderLandoConflictError | ProviderLandoStateError>;
  readonly eventService?: BringUpOptions["eventService"];
  readonly logFileAccess?: LogFileAccess;
  readonly locateContainerHelper?: ResolveContainerHelper;
  readonly resolveContainerHelper?: ResolveContainerHelper;
  readonly sanitizeAppliedPlan?: (plan: AppPlanBase) => AppPlanBase;
}

const makeNoPlanError = noPlanErrorFactory({
  providerId: PROVIDER_ID,
  implementer: "provider-podman",
  remediation: "Run `lando start` (or `lando app:start`) to start the app, then retry.",
});

const podmanUnavailable = (
  operation: string,
  socketPath: string,
  cause: unknown,
  ctx: ProviderErrorContext,
) => {
  const redactor = redactorFor(ctx);
  return new ProviderUnavailableError({
    providerId: PROVIDER_ID,
    operation,
    message: redactString(`The Podman socket "${socketPath}" is not reachable.`, redactor),
    remediation:
      cause instanceof ProviderUnavailableError && cause.remediation === podmanSocketAccess
        ? podmanSocketAccess
        : podmanSocketUnavailable,
    ...(cause === undefined ? {} : { cause }),
  });
};

/**
 * Tagged subclass of `ProviderUnavailableError` raised when the user-installed
 * Podman server reports a version below the supported runtime floor. The
 * server version comes from the `/libpod/info` payload already fetched for
 * provider availability; no `podman` CLI command is executed.
 */
export class PodmanServerVersionUnsupportedError extends ProviderUnavailableError {
  constructor(observedVersion: string, redactor = hostSecretsRedactor()) {
    super({
      providerId: PROVIDER_ID,
      operation: "select",
      message: redactString(
        `Podman server version "${observedVersion}" (reported by the Podman API /libpod/info) does not satisfy the required minimum ${MINIMUM_PODMAN_VERSION}.`,
        redactor,
      ),
      details: redactDetails(
        {
          observedVersion,
          source: "libpod-info",
          minimumVersion: MINIMUM_PODMAN_VERSION,
        },
        redactor,
      ),
      remediation: `Upgrade Podman Desktop or your system Podman to >= ${MINIMUM_PODMAN_VERSION}, then retry.`,
    });
  }
}

const infoServerVersion = (info: unknown): string | undefined => {
  if (typeof info !== "object" || info === null) return undefined;
  const version = "version" in info ? info.version : undefined;
  if (typeof version !== "object" || version === null || !("Version" in version)) return undefined;
  const serverVersion = version.Version;
  return typeof serverVersion === "string" ? serverVersion : undefined;
};

const enforceServerVersionFloor = (
  info: unknown,
  redactor: ReturnType<typeof redactorFor>,
): Effect.Effect<string, PodmanServerVersionUnsupportedError> => {
  const observed = infoServerVersion(info);
  if (observed === undefined) {
    return Effect.fail(new PodmanServerVersionUnsupportedError("unknown", redactor));
  }
  return podmanVersionMeetsFloor(observed, MINIMUM_PODMAN_VERSION)
    ? Effect.succeed(observed)
    : Effect.fail(new PodmanServerVersionUnsupportedError(observed, redactor));
};

/**
 * Construct a `RuntimeProvider` Live Layer service for the user-installed
 * Podman host. Fails closed with `ProviderLandoConflictError` if
 * `@lando/provider-lando`'s persisted setup-state claims the same socket.
 */
const assembleRuntimeProvider = (
  options: ProviderLayerOptions,
  PODMAN_CTX: ProviderErrorContext,
): Effect.Effect<RuntimeProviderWithContainerEvents, ProviderCapabilityError | ProviderUnavailableError> => {
  if (options.platform === undefined) {
    return Effect.fail(
      new ProviderUnavailableError({
        providerId: PROVIDER_ID,
        operation: "select",
        message: "provider-podman construction requires the resolved host platform.",
        remediation: "Pass the resolved host platform when constructing the Podman provider.",
      }),
    );
  }
  const platform = options.platform;
  const family = hostPlatformFamily(platform);
  const effectiveEnv = options.env ?? process.env;
  let socketPath: string;
  try {
    socketPath = resolvePodmanSocket({
      ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
      platform,
      env: effectiveEnv,
    });
  } catch (cause) {
    if (cause instanceof ProviderUnavailableError) return Effect.fail(cause);
    throw cause;
  }
  const unsupportedSocketError =
    options.podmanApi === undefined
      ? unsupportedSocket(platform, socketPath, redactorFor(PODMAN_CTX))
      : undefined;
  if (unsupportedSocketError !== undefined) return Effect.fail(unsupportedSocketError);
  const podmanApi =
    options.podmanApi ??
    (options.podmanApiFactory === undefined
      ? makeRuntimePodmanApiClient(socketPath, PODMAN_CTX)
      : options.podmanApiFactory(socketPath));

  let desktopMachineName: string | undefined;
  if (family === "darwin" || family === "win32") {
    // Resolve eagerly so an invalid LANDO_PODMAN_MACHINE surfaces as a typed
    // ProviderUnavailableError instead of throwing synchronously inside the
    // failure mapping below (which would become a Cause.Die defect).
    try {
      desktopMachineName = resolvePodmanDesktopMachine(effectiveEnv);
    } catch (cause) {
      if (cause instanceof ProviderUnavailableError) return Effect.fail(cause);
      throw cause;
    }
  }

  const conflictCheck =
    options.conflictDetector !== undefined
      ? options.conflictDetector(socketPath)
      : options.stateDir === undefined
        ? noConflict()
        : detectProviderLandoConflict(options.stateDir, socketPath);

  const endpoint = socketPath.startsWith("/") ? `unix://${socketPath}` : socketPath;
  const podmanStorage = makePodmanStorageIdentity(podmanApi, endpoint, PODMAN_CTX);
  const readEngineIdentity = podmanStorage.read().pipe(Effect.catch(() => Effect.succeed(undefined)));
  const gatedRuntime = podmanApi.info.pipe(
    Effect.flatMap((info) =>
      enforceServerVersionFloor(info, redactorFor(PODMAN_CTX)).pipe(
        Effect.map((serverVersion) => {
          const containerArch = engineInfoArchitecture(info);
          const capabilities = podmanCapabilitiesForPlatform(
            platform,
            hostProxyContainerTargets(containerArch),
            engineInfoRootless(info) ?? true,
          );
          return {
            serverVersion,
            statusObservation: podmanAmd64Registration(info, "provider-selection"),
            crunAdvisory: crunExecAdvisory(info),
            capabilities: {
              ...capabilities,
              serviceHealth: podmanServiceHealth(info),
            },
          };
        }),
      ),
    ),
    mapFailures((cause) => {
      if (cause instanceof PodmanServerVersionUnsupportedError) return cause;
      if (cause instanceof ProviderUnavailableError) {
        if (isEngineSilent(cause)) return cause;
        if ((family === "darwin" || family === "win32") && isLikelyMachineNotRunning(cause)) {
          return new PodmanMachineNotRunningError({
            platform: family,
            machineName: desktopMachineName ?? resolvePodmanDesktopMachine(effectiveEnv),
            socketPath,
            cause,
          });
        }
        return podmanUnavailable("capabilities", socketPath, cause, PODMAN_CTX);
      }
      if (cause instanceof ProviderInternalError) {
        return podmanUnavailable("capabilities", socketPath, cause, PODMAN_CTX);
      }
      return cause;
    }),
  );
  return Effect.gen(function* () {
    yield* conflictCheck;
    const {
      serverVersion,
      statusObservation,
      crunAdvisory,
      capabilities: baseCapabilities,
    } = yield* gatedRuntime;
    const agentBridge = yield* resolvePodmanAgentBridge({ ...options, platform });
    const engineIdentity = yield* readEngineIdentity;
    const assembled = assembleContainerRuntimeProvider({
      providerId: providerIdBranded,
      providerName: "provider-podman",
      platform,
      ctx: PODMAN_CTX,
      api: podmanApi,
      capabilities: baseCapabilities,
      dialect: {
        pull: libpodPullDialect,
        wait: libpodWaitDialect,
        volumeCreationLabels: podmanVolumeCreationLabels,
      },
      appliedState: {
        ...(options.appliedPlanState === undefined ? {} : { store: options.appliedPlanState }),
        ...(options.sanitizeAppliedPlan === undefined ? {} : { sanitize: options.sanitizeAppliedPlan }),
        load: loadAppliedPlanStrict,
        persist: persistAppliedPlan,
        remove: removeAppliedPlan,
        noPlanError: makeNoPlanError,
      },
      endpointNamespace: endpoint,
      daemonUrl: socketPath,
      podmanStorage,
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      userDataRoot: options.userDataRoot,
      fileModeStagingRoot: options.fileModeStagingRoot,
      env: effectiveEnv,
      ...(options.eventService === undefined ? {} : { eventService: options.eventService }),
      ...(options.logFileAccess === undefined ? {} : { logFileAccess: options.logFileAccess }),
      ...(options.locateContainerHelper === undefined
        ? {}
        : { locateContainerHelper: options.locateContainerHelper }),
      ...(options.resolveContainerHelper === undefined
        ? {}
        : { resolveContainerHelper: options.resolveContainerHelper }),
      ...(crunAdvisory === undefined ? {} : { crunExecDenied: true }),
    });
    const plans = assembled.planState.appliedPlans.plans;

    return {
      id: PROVIDER_ID,
      displayName: "Podman Runtime Provider (user-installed)",
      version: packageJson.version,
      platform,
      runtimeIdentity: endpoint,
      readEngineIdentity,
      ...(engineIdentity === undefined ? {} : { engineIdentity }),
      ...(crunAdvisory === undefined ? {} : { advisories: [crunAdvisory] }),
      capabilities: {
        ...assembled.capabilities,
        ...(agentBridge === undefined ? {} : { agentSocket: { delivery: "guest-bridge" } }),
      },
      ...agentBridge,
      isAvailable: podmanApi.info.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          error instanceof ProviderUnavailableError && isEngineSilent(error)
            ? Effect.fail(error)
            : Effect.succeed(false),
        ),
      ),
      appliedPlans:
        options.appliedPlanState === undefined
          ? Effect.succeed([])
          : listAppliedPlans(options.appliedPlanState).pipe(Effect.map(({ plans }) => plans)),
      setup: Effect.fn("RuntimeProvider.setup")(() => Effect.void),
      getStatus: podmanApi.ping.pipe(
        Effect.as({ state: "running" as const, message: "ready", ...statusObservation }),
        mapFailures((error) =>
          error instanceof ProviderUnavailableError && !isEngineSilent(error)
            ? unreachablePodman(error)
            : error,
        ),
      ),
      getVersions: Effect.succeed({ provider: packageJson.version, runtime: serverVersion }),
      getContainerDiedEvents: getContainerDiedEvents(podmanApi, PODMAN_CTX),
      ...assembled.operations,
      list: makeAppliedPlanServiceList({
        api: podmanApi,
        ctx: PODMAN_CTX,
        providerId: providerIdBranded,
        loadPlans:
          options.appliedPlanState === undefined
            ? Effect.sync(() => [...plans.values()])
            : listAppliedPlans(options.appliedPlanState).pipe(
                Effect.map(({ plans: diskPlans }) => diskPlans),
              ),
      }),
    } satisfies RuntimeProviderWithContainerEvents;
  });
};

export const makeRuntimeProvider = Effect.fnUntraced(function* (
  options: ProviderLayerOptions = {},
): Effect.fn.Return<RuntimeProviderWithContainerEvents, ProviderCapabilityError | ProviderUnavailableError> {
  const ctx = yield* runtimeDiagnosticContext({
    ...PODMAN_CTX_BASE,
    env: { ...(options.env ?? process.env) },
  });
  const found = yield* Effect.serviceOption(AppPlanSanitizer);
  return yield* assembleRuntimeProvider(
    options.sanitizeAppliedPlan !== undefined || found._tag === "None"
      ? options
      : { ...options, sanitizeAppliedPlan: found.value.sanitizeForPersistence },
    ctx,
  );
});

export const layer = (options: ProviderLayerOptions = {}) =>
  Layer.effect(RuntimeProvider, makeRuntimeProvider(options));

export const layerDefault = layer();

export const manifest = Schema.decodeSync(PluginManifest)({
  name: PLUGIN_NAME,
  version: packageJson.version,
  api: 4,
  requires: { "@lando/core": "^4.0.0" },
  description: "Opt-in user-installed Podman RuntimeProvider implementation.",
  enabled: true,
  contributes: { providers: [PROVIDER_ID] },
  entry: "./src/index.ts",
});

const conflictCheck: PluginDoctorCheckContribution = {
  id: "provider-conflict",
  run: (input) => {
    const stateDir = input.stateDir;
    if (input.providerId !== PROVIDER_ID || stateDir === undefined || stateDir.length === 0) {
      return Effect.succeed([]);
    }
    const socketPath = resolvePodmanSocket({ platform: input.platform, env: input.env });
    return detectProviderLandoConflict(stateDir, socketPath).pipe(
      Effect.as([]),
      Effect.catch((error) => {
        if (!(error instanceof ProviderLandoConflictError)) return Effect.die(error);
        const report = {
          name: "provider-conflict",
          status: "warn",
          severity: "warn",
          runtimeStatus: "conflict",
          runtime: { running: false },
          context: {
            providerId: input.providerId,
            providerKind: "user-installed",
            providerVersion: "unknown",
            runtimeStatus: "conflict",
            platform: input.platform,
            conflictKind: "provider-lando-podman-socket",
            socketPath,
            providerLandoStatePath: providerLandoSetupStatePath(stateDir),
          },
          solutions: [
            {
              kind: "manual",
              description: error.remediation ?? "",
              command: `lando setup --provider=${error.providerId}`,
            },
          ],
          preempts: true,
        } satisfies PluginDoctorReport;
        return Effect.succeed([report]);
      }),
    );
  },
};

const runtimeProviderId = ProviderId.make(PROVIDER_ID);

export const plugin = definePlugin({
  name: manifest.name,
  manifest,
  runtimeProviders: new Map([
    [
      runtimeProviderId,
      {
        id: runtimeProviderId,
        purge: Effect.fn("Podman.preflightPurge")(function* (input) {
          const endpoint = resolvePodmanSocket(input);
          const ctx = podmanContextForEnv(input.env);
          const unsupported = unsupportedSocket(input.platform, endpoint, redactorFor(ctx));
          const scope = { ...input, pluginId: PLUGIN_NAME };
          if (unsupported)
            return yield* preflightRecordedPurge(
              ctx,
              scope,
              { list: listAppliedPlans, remove: removeAppliedPlan },
              {
                kind: "skipped" as const,
                endpoint: "Podman socket",
                reason: "Unsupported socket transport",
              },
            );
          return yield* preflightRecordedPurge(
            ctx,
            scope,
            { list: listAppliedPlans, remove: removeAppliedPlan },
            {
              api: makeRuntimePodmanApiClient(endpoint, ctx),
              endpoint,
              dialect: "podman",
            },
          );
        }),
        declaredCapabilities: (platform, arch) =>
          podmanCapabilitiesForPlatform(platform, hostProxyContainerTargets(arch)),
        resourceOwnership: (ctx, root) =>
          makeResourceOwnershipStore(PROVIDER_ID, ctx.stateStore).summary(root),
        appliedStateInventory: (ctx) => listAppliedPlans(ctx.stateStore),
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
          return yield* makeRuntimeProvider({
            platform,
            env,
            stateDir: `${paths.roots.userDataRoot}/providers`,
            appliedPlanState: ctx.stateStore,
            locateContainerHelper,
            resolveContainerHelper,
            sanitizeAppliedPlan,
            userDataRoot: paths.roots.userDataRoot,
            ...(eventService === undefined ? {} : { eventService }),
          });
        }),
      },
    ],
  ]),
  doctorChecks: [conflictCheck],
});

export type { PodmanApiClient } from "@lando/container-runtime/engine-api";
export { providerLandoSetupStatePath } from "./provider-lando-state.ts";
