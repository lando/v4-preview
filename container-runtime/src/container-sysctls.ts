import type { EngineDialect } from "./dialect.ts";

const PODMAN_LISTEN_SYSCTLS = { "net.ipv4.ip_unprivileged_port_start": "0" } as const;

// `none` still owns its loopback namespace; a joined namespace must keep its owner's policy.
export const defaultContainerSysctls = (engine: EngineDialect, networkMode?: string) =>
  engine === "libpod" &&
  networkMode !== "host" &&
  networkMode !== "pod" &&
  !networkMode?.startsWith("container:") &&
  !networkMode?.startsWith("service:") &&
  !networkMode?.startsWith("ns:")
    ? PODMAN_LISTEN_SYSCTLS
    : undefined;

export const withContainerSysctls = <
  Config extends Readonly<Record<string, unknown>> & {
    readonly NetworkMode?: string;
    readonly Sysctls?: Readonly<Record<string, string>>;
  },
>(
  engine: EngineDialect,
  config: Config,
) => {
  const defaults = defaultContainerSysctls(engine, config.NetworkMode);
  return defaults === undefined ? config : { ...config, Sysctls: { ...defaults, ...config.Sysctls } };
};
