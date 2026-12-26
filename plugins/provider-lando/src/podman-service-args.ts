import {
  type ManagedPodmanNetwork,
  managedPodmanOverlayEnv,
} from "@lando/container-runtime/podman/managed-invocation";

import { buildManagedRuntimeServiceArgs } from "./managed-runtime-service.ts";

export interface PodmanServiceSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly socketPath: string;
  readonly cwd?: string;
}

const runtimeBinDirFromPodman = (podmanBin: string): string | undefined => {
  const separator = podmanBin.lastIndexOf("/");
  return separator > 0 ? podmanBin.slice(0, separator) : undefined;
};

export const buildPodmanServiceArgs = (p: {
  readonly podmanBin: string;
  readonly storageDir: string;
  readonly runRoot: string;
  readonly configDir: string;
  readonly socketPath: string;
  readonly privateRuntimeDir: string | undefined;
  /** Invocation host env; its PATH keeps the host search path after the runtime bin directory. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The installed runtime schedules healthchecks inside the service; opt the service in. */
  readonly serviceHealthchecks?: boolean;
  readonly network?: ManagedPodmanNetwork;
}): PodmanServiceSpec => {
  const runtimeBinDir = runtimeBinDirFromPodman(p.podmanBin);
  const hostPath = (p.env ?? process.env).PATH;
  // Always prepend the runtime bin so netavark can exec the bundled nft helper.
  // The systemd-run shim for Podman descendants lives in the same directory.
  return {
    command: p.podmanBin,
    env: managedPodmanOverlayEnv({
      runtimeConfigDir: p.configDir,
      ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
      ...(p.privateRuntimeDir === undefined ? {} : { privateRuntimeDir: p.privateRuntimeDir }),
      ...(hostPath === undefined ? {} : { hostPath }),
      ...(p.serviceHealthchecks === true ? { serviceHealthchecks: true } : {}),
      ...(p.network === undefined ? {} : { network: p.network }),
    }),
    args: buildManagedRuntimeServiceArgs({
      runtimeStorageDir: p.storageDir,
      runtimeRunDir: p.runRoot,
      runtimeConfigDir: p.configDir,
      ...(runtimeBinDir === undefined ? {} : { runtimeBinDir }),
      providerSocketPath: p.socketPath,
    }),
    socketPath: p.socketPath,
    // conmon getcwd() fails if the daemon inherited a CLI cwd that later vanished
    // (guide e2e temp dirs, `cd`+rm). Bind the service to the durable run root.
    cwd: p.runRoot,
  };
};
