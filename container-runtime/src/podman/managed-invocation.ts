import { createHash } from "node:crypto";
import { delimiter, dirname } from "node:path";
import { isManagedPodmanSocketArg, managedPodmanSocketUrl } from "./socket-url.ts";

export { isManagedPodmanSocketArg, managedPodmanSocketUrl };

/** Linux `sockaddr_un.sun_path` cap for a plain net.Listen API socket. */
export const MANAGED_SOCKET_PATH_MAX_BYTES = 107;

const PRIVATE_RUNTIME_DIR_PREFIX = "lando-";
const PRIVATE_RUNTIME_HASH_HEX_LENGTH = 16;

const HOST_ENV_ALLOWLIST = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REGISTRY_AUTH_FILE",
  "DOCKER_CONFIG",
]);

const PODMAN_REDIRECT_DENYLIST = new Set([
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "CONTAINER_SSHKEY",
  "CONTAINER_PASSPHRASE",
  "CONTAINER_PROXY",
  "PODMAN_CONNECTIONS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "_PODMAN_PAUSE",
  "PODMAN_NO_PAUSE_PROCESS",
  "_CONTAINERS_USERNS_CONFIGURED",
  "_CONTAINERS_ROOTLESS_UID",
  "_CONTAINERS_ROOTLESS_GID",
]);

export interface ManagedPodmanGlobalArgsParts {
  readonly runtimeStorageDir: string;
  readonly runtimeRunDir: string;
  readonly runtimeConfigDir: string;
  readonly runtimeBinDir?: string;
}

export interface ManagedPodmanOverlayEnvParts {
  readonly runtimeConfigDir: string;
  readonly runtimeBinDir?: string;
  readonly privateRuntimeDir?: string;
  readonly hostPath?: string;
  /**
   * The installed runtime's Podman schedules healthchecks inside `podman system service` when the
   * service opts in. Set it only for a runtime that ships that scheduler: the overlay is launch
   * identity, so a change relaunches the service.
   */
  readonly serviceHealthchecks?: boolean;
  /** Absent unless Lando config sets a proxy, CA, or mirror, so nothing changes for anyone else. */
  readonly network?: ManagedPodmanNetwork;
}

/** What the launch identity says about the configured network settings. It never holds a proxy URL. */
export interface ManagedPodmanNetwork {
  /** Changes whenever the settings do, so a running service that lacks them is relaunched. */
  readonly digest: string;
  readonly ca?: { readonly bundlePath: string; readonly trustHost: boolean };
}

/** Opt-in for the scheduler the managed runtime's Podman runs inside `podman system service`. */
const MANAGED_SERVICE_HEALTHCHECKS_ENV = "PODMAN_SERVICE_HEALTHCHECKS";

const managedNetworkEnv = ({ digest, ca }: ManagedPodmanNetwork): Readonly<Record<string, string>> => ({
  LANDO_MANAGED_NETWORK_SETTINGS: digest,
  ...(ca === undefined ? {} : { SSL_CERT_FILE: ca.bundlePath }),
  // Go still reads the host's certificate directories unless this names another one.
  ...(ca === undefined || ca.trustHost ? {} : { SSL_CERT_DIR: dirname(ca.bundlePath) }),
});

/** The launch identity without what {@link ManagedPodmanNetwork} adds to it. */
export const withoutManagedNetworkEnv = ({
  LANDO_MANAGED_NETWORK_SETTINGS: _digest,
  SSL_CERT_FILE: _bundle,
  SSL_CERT_DIR: _bundleDir,
  ...identity
}: Readonly<Record<string, string>>): Readonly<Record<string, string>> => identity;

export const privateRuntimeDirName = (canonicalRuntimeDir: string): string => {
  const digest = createHash("sha256").update(canonicalRuntimeDir).digest("hex");
  return `${PRIVATE_RUNTIME_DIR_PREFIX}${digest.slice(0, PRIVATE_RUNTIME_HASH_HEX_LENGTH)}`;
};

export const managedSocketPathByteLength = (socketPath: string): number =>
  Buffer.byteLength(socketPath, "utf8");

export const managedPodmanGlobalArgs = (parts: ManagedPodmanGlobalArgsParts): ReadonlyArray<string> => {
  const storageOptions =
    parts.runtimeBinDir === undefined
      ? []
      : ["--storage-opt", `overlay.mount_program=${parts.runtimeBinDir}/fuse-overlayfs`];

  return [
    "--root",
    parts.runtimeStorageDir,
    "--runroot",
    parts.runtimeRunDir,
    "--config",
    parts.runtimeConfigDir,
    ...storageOptions,
  ];
};

/**
 * Persisted launch identity for the managed Linux service. Host PATH after the
 * runtime bin is not identity (prefix comparison only); host values otherwise
 * never land in podman.pid.launch.json.
 */
export const managedPodmanOverlayEnv = (
  parts: ManagedPodmanOverlayEnvParts,
): Readonly<Record<string, string>> => {
  const hostPath = parts.hostPath ?? "";
  const pathValue =
    parts.runtimeBinDir === undefined
      ? hostPath.length > 0
        ? hostPath
        : undefined
      : hostPath.length === 0
        ? parts.runtimeBinDir
        : `${parts.runtimeBinDir}${delimiter}${hostPath}`;

  return {
    CONTAINERS_CONF: `${parts.runtimeConfigDir}/containers.conf`,
    CONTAINERS_REGISTRIES_CONF: `${parts.runtimeConfigDir}/registries.conf`,
    XDG_CONFIG_HOME: parts.runtimeConfigDir,
    DISABLE_HC_SYSTEMD: "true",
    LANDO_MANAGED_CONFIG_REVISION: "2-native-init",
    ...(parts.serviceHealthchecks === true ? { [MANAGED_SERVICE_HEALTHCHECKS_ENV]: "1" } : {}),
    ...(parts.network === undefined ? {} : managedNetworkEnv(parts.network)),
    ...(parts.privateRuntimeDir === undefined ? {} : { XDG_RUNTIME_DIR: parts.privateRuntimeDir }),
    ...(pathValue === undefined ? {} : { PATH: pathValue }),
  };
};

export const managedPodmanChildEnv = (
  overlay: Readonly<Record<string, string>>,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => {
  const child: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined || !(HOST_ENV_ALLOWLIST.has(key) || key.startsWith("LC_"))) continue;
    child[key] = value;
  }
  return { ...child, ...overlay };
};

export interface ManagedPodmanVersionProbeEnvParts {
  readonly probeDir: string;
  readonly runtimeBinDir: string;
  readonly hostPath?: string;
}

/**
 * Isolated environment for probing the bundled Linux `podman --version`: strips host Podman
 * overrides/config and redirects home/temp/XDG paths to an ephemeral probe directory.
 */
export const managedPodmanVersionProbeEnv = (
  parts: ManagedPodmanVersionProbeEnvParts,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => {
  const hostPath = parts.hostPath ?? "";
  const pathValue =
    hostPath.length === 0 ? parts.runtimeBinDir : `${parts.runtimeBinDir}${delimiter}${hostPath}`;
  return managedPodmanChildEnv(
    {
      HOME: parts.probeDir,
      TMPDIR: parts.probeDir,
      XDG_CONFIG_HOME: `${parts.probeDir}/config`,
      XDG_DATA_HOME: `${parts.probeDir}/data`,
      XDG_RUNTIME_DIR: parts.probeDir,
      CONTAINERS_CONF: "/dev/null",
      CONTAINERS_STORAGE_CONF: "/dev/null",
      CONTAINERS_REGISTRIES_CONF: "/dev/null",
      PATH: pathValue,
    },
    hostEnv,
  );
};

/**
 * Drop Podman/container redirect and pause-control variables for macOS/Windows
 * `podman machine` / `--connection` CLI spawns. Does not apply Linux XDG/config overlay.
 */
export const withoutPodmanRedirectsDefined = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || PODMAN_REDIRECT_DENYLIST.has(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
};

/** Host POSIX shell that restores the private runtime dir between the scope launcher and Podman. */
export const MANAGED_SCOPE_SH_BIN = "/bin/sh";
// `/bin/sh` avoids `env` misparsing `=` in podmanArgv[0]; omit `--` after `exec` because dash rejects `exec --`.
const MANAGED_SCOPE_SH_SCRIPT = 'export XDG_RUNTIME_DIR="$1"; shift; exec "$@"';
const MANAGED_SCOPE_SH_ARGV0 = "lando-podman-scope";
const MANAGED_SCOPE_DESCRIPTION = "Lando managed Podman runtime";

/** A delegated user-scope launch of the managed service on Linux. */
export interface ManagedPodmanScopeLaunch {
  /** Absolute host `systemd-run`, never the runtime-bin shim. */
  readonly systemdRun: string;
  /** Pass `--expand-environment=no` (systemd 254+) so `$` in data-root paths is never expanded. */
  readonly expandEnvironmentFlag: boolean;
  readonly privateRuntimeDir: string;
}

/**
 * `systemd-run --user --scope` registers its own PID in a delegated scope and then execs the
 * command, so the launched PID becomes `/bin/sh`, then Podman with exactly `podmanArgv`.
 */
export const managedPodmanScopeArgv = (
  launch: ManagedPodmanScopeLaunch,
  podmanArgv: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  launch.systemdRun,
  "--user",
  "--scope",
  "--quiet",
  "--collect",
  "-p",
  "Delegate=yes",
  ...(launch.expandEnvironmentFlag ? ["--expand-environment=no"] : []),
  `--description=${MANAGED_SCOPE_DESCRIPTION}`,
  "--",
  MANAGED_SCOPE_SH_BIN,
  "-c",
  MANAGED_SCOPE_SH_SCRIPT,
  MANAGED_SCOPE_SH_ARGV0,
  launch.privateRuntimeDir,
  ...podmanArgv,
];

/**
 * Environment for the scope launcher: the managed child env with the user's real runtime dir, so
 * `systemd-run` reaches the manager through `<dir>/systemd/private`. No D-Bus address is added.
 */
export const managedPodmanScopeLauncherEnv = (
  childEnv: Readonly<Record<string, string>>,
  userRuntimeDir: string,
): Readonly<Record<string, string>> => ({ ...childEnv, XDG_RUNTIME_DIR: userRuntimeDir });

const samePodmanArgv = (
  actual: ReadonlyArray<string>,
  expected: ReadonlyArray<string>,
  socketPath?: string,
): boolean => {
  if (actual.length !== expected.length) return false;
  const lastIndex = expected.length - 1;
  return actual.every((arg, index) => {
    const expectedArg = expected[index];
    if (arg === expectedArg) return true;
    return (
      socketPath !== undefined &&
      index === lastIndex &&
      expectedArg !== undefined &&
      isManagedPodmanSocketArg(expectedArg, socketPath) &&
      isManagedPodmanSocketArg(arg, socketPath)
    );
  });
};

/**
 * Whether `actual` is the managed service at any exec stage of its launch: the scope launcher,
 * the `/bin/sh` wrapper that follows it, or Podman itself. The launched PID passes through all
 * three, so ownership checks that run before the exec chain completes still recognize it.
 */
export const isManagedPodmanLaunchStage = (
  actual: ReadonlyArray<string>,
  podmanArgv: ReadonlyArray<string>,
  privateRuntimeDir?: string,
  socketPath?: string,
): boolean => {
  if (samePodmanArgv(actual, podmanArgv, socketPath)) return true;
  let shIndex: number;
  if (actual[0] === MANAGED_SCOPE_SH_BIN) {
    shIndex = 0;
  } else {
    const dashDash = actual.indexOf("--");
    const launcher = actual[0] ?? "";
    if (
      dashDash <= 0 ||
      actual[dashDash + 1] !== MANAGED_SCOPE_SH_BIN ||
      !launcher.startsWith("/") ||
      !launcher.endsWith("/systemd-run") ||
      !actual.slice(1, dashDash).includes("--scope")
    ) {
      return false;
    }
    shIndex = dashDash + 1;
  }
  if (actual.length < shIndex + 5) return false;
  if (
    actual[shIndex + 1] !== "-c" ||
    actual[shIndex + 2] !== MANAGED_SCOPE_SH_SCRIPT ||
    actual[shIndex + 3] !== MANAGED_SCOPE_SH_ARGV0
  ) {
    return false;
  }
  const recordedPrivateDir = actual[shIndex + 4] ?? "";
  if (
    privateRuntimeDir === undefined
      ? recordedPrivateDir.length === 0
      : recordedPrivateDir !== privateRuntimeDir
  ) {
    return false;
  }
  return samePodmanArgv(actual.slice(shIndex + 5), podmanArgv, socketPath);
};

/** Launch record written next to the service pid file; scripts read `.env.XDG_RUNTIME_DIR` from it. */
export const managedLaunchStatePath = (pidPath: string): string => `${pidPath}.launch.json`;
