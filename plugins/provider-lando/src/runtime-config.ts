import { chmod, lstat, mkdir, readFile } from "node:fs/promises";
import { ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Effect } from "effect";

export interface WriteManagedRuntimeContainersConfOptions {
  readonly runtimeBinDir: string;
  readonly runtimeConfigDir: string;
  readonly nativeInit?: boolean;
  /**
   * The runtime schedules healthchecks inside its service. Nothing in Lando reads `health_status`
   * events, and a one-second check would otherwise append one to the events log every second.
   */
  readonly serviceHealthchecks?: boolean;
}

const TOML_STRING_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  '"': '\\"',
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

export const escapeTomlString = (value: string): string => {
  let out = "";
  for (const ch of value) {
    const escaped = TOML_STRING_ESCAPES[ch];
    if (escaped !== undefined) {
      out += escaped;
    } else {
      const code = ch.charCodeAt(0);
      out += code <= 0x1f || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
    }
  }
  return out;
};

// Podman's empty default binds published ports on every interface; loopback-only
// keeps managed-runtime bindings off the LAN.
const MANAGED_DEFAULT_HOST_IPS = ["127.0.0.1", "::1"] as const;
const MANAGED_REGISTRIES_CONF = 'unqualified-search-registries = ["docker.io"]\n';
const MANAGED_SIGNATURE_POLICY = `{
  "default": [
    {
      "type": "insecureAcceptAnything"
    }
  ],
  "transports": {
    "docker-daemon": {
      "": [
        {
          "type": "insecureAcceptAnything"
        }
      ]
    }
  }
}
`;

// Netavark starts aardvark-dns via `systemd-run --scope --user` when systemd is
// booted. Podman and its descendants run with the private XDG_RUNTIME_DIR, which
// has no user-manager socket, so this exec-only shim always stands in for it. The
// service's own delegated scope is created by the launcher with the host
// systemd-run, never through this shim.
const MANAGED_SYSTEMD_RUN_SHIM = `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      break
      ;;
    --scope|--user|--system|--quiet|-q|--collect|--wait|--remain-after-exit|--no-block|--pipe|--pty|--same-dir)
      shift
      ;;
    --unit|--slice|--uid|--gid|--description|--property|-p|--service-type|--working-directory|--setenv)
      shift
      if [ "$#" -gt 0 ]; then
        shift
      fi
      ;;
    --unit=*|--slice=*|--uid=*|--gid=*|--description=*|--property=*|--service-type=*|--working-directory=*|--setenv=*)
      shift
      ;;
    -*)
      shift
      ;;
    *)
      break
      ;;
  esac
done
exec "$@"
`;

const MANAGED_CONFIG_MODE = 0o600;
const MANAGED_SHIM_MODE = 0o755;

const systemdRunShimPath = (runtimeBinDir: string): string =>
  `${runtimeBinDir.replace(/\/+$/u, "")}/systemd-run`;

const ensureContentAndMode = async (path: string, content: string, mode: number): Promise<void> => {
  try {
    const info = await lstat(path);
    if (info.isFile()) {
      const existing = await readFile(path, "utf8");
      if (existing === content) {
        if ((info.mode & 0o7777) !== mode) {
          await chmod(path, mode);
        }
        return;
      }
    }
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT")) throw cause;
  }
  await writeFileAtomic(path, content, { mode, ownerOnly: "best-effort" });
};

/**
 * Writes the registries file the service about to launch reads, with `mirrors` as extra entries. A
 * running service rereads it, so only a launch may change it.
 */
export const writeManagedRegistriesConf = (
  runtimeConfigDir: string,
  mirrors?: string,
): Effect.Effect<void, ProviderUnavailableError> =>
  Effect.tryPromise({
    try: () =>
      ensureContentAndMode(
        `${runtimeConfigDir.replace(/\/+$/u, "")}/registries.conf`,
        mirrors === undefined ? MANAGED_REGISTRIES_CONF : `${MANAGED_REGISTRIES_CONF}\n${mirrors}`,
        MANAGED_CONFIG_MODE,
      ),
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "Failed to write the Lando managed runtime registries.conf.",
        remediation: "Verify the Lando runtime config directory is writable, then retry.",
        cause,
      }),
  });

export const writeManagedRuntimeContainersConf = (
  options: WriteManagedRuntimeContainersConfOptions,
): Effect.Effect<void, ProviderUnavailableError> =>
  Effect.tryPromise({
    try: async () => {
      const defaultHostIps = MANAGED_DEFAULT_HOST_IPS.map((ip) => `"${ip}"`).join(", ");
      const binDir = escapeTomlString(options.runtimeBinDir);
      // Pin conmon and the crun OCI runtime to the bundled binaries: host copies
      // (e.g. a pre-Podman-6 crun on CI runners) fail container start with
      // "crun: unknown version specified". log_driver stays k8s-file because the
      // bundled static conmon has no journald support. cgroupfs avoids a systemd
      // user session that WSL and headless hosts often lack; keeping conmon in the
      // parent cgroup prevents one container from blocking later conmon launches.
      // Do not set network.network_backend: Podman 6.0.1 accepts only netavark.
      // Pasta is a helper binary in this directory, not a valid backend name.
      // Netavark execs nft from PATH; Lando provisions nft into runtime/bin.
      const initPath = options.nativeInit === false ? "" : `init_path = "${binDir}/catatonit"\n`;
      const healthcheckEvents = options.serviceHealthchecks === true ? "healthcheck_events = false\n" : "";
      const body = `[containers]\n${initPath}cgroups = "no-conmon"\nlog_driver = "k8s-file"\n[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\n${healthcheckEvents}helper_binaries_dir = ["${binDir}"]\nconmon_path = ["${binDir}/conmon"]\nruntime = "crun"\n[engine.runtimes]\ncrun = ["${binDir}/crun"]\n[network]\ndefault_host_ips = [${defaultHostIps}]\n`;
      await mkdir(options.runtimeConfigDir, { recursive: true, mode: 0o755 });
      const configDir = options.runtimeConfigDir.replace(/\/+$/u, "");
      const containersConfigDir = `${configDir}/containers`;
      await mkdir(containersConfigDir, { recursive: true, mode: 0o755 });
      await ensureContentAndMode(`${configDir}/containers.conf`, body, MANAGED_CONFIG_MODE);
      await ensureContentAndMode(
        `${containersConfigDir}/policy.json`,
        MANAGED_SIGNATURE_POLICY,
        MANAGED_CONFIG_MODE,
      );
      await mkdir(options.runtimeBinDir, { recursive: true, mode: 0o755 });
      await ensureContentAndMode(
        systemdRunShimPath(options.runtimeBinDir),
        MANAGED_SYSTEMD_RUN_SHIM,
        MANAGED_SHIM_MODE,
      );
    },
    catch: (cause) =>
      new ProviderUnavailableError({
        providerId: "lando",
        operation: "setup",
        message: "Failed to write the Lando managed runtime containers.conf.",
        remediation: "Verify the Lando runtime config directory is writable, then rerun `lando setup`.",
        cause,
      }),
  });
