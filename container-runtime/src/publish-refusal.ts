import type { PublishRefusal } from "@lando/sdk/errors";
import type { PortNumber } from "@lando/sdk/schema";

const permissionRefusals = [
  /cannot expose privileged port (\d+)\b(?:, you can add [^\r\n]*?\(currently (\d+)\))?/giu,
  /Listen failed for HOST (?:TCP|UDP) port \S*\/(\d+): Permission denied/giu,
  /listen (?:tcp|udp)[46]? \S*:(\d+): bind: permission denied/giu,
] as const;

const occupiedRefusals = [
  /listen (?:tcp|udp)[46]? \S*:(\d+): bind: address already in use/giu,
  /Listen failed for HOST (?:TCP|UDP) port \S*\/(\d+): Address already in use/giu,
  /Bind for \S*:(\d+) failed: port is already allocated/giu,
  // Moby's direct socket bind reports HostIP:HostPort/Proto, or HostIP:HostPort:ContainerIP:ContainerPort/Proto.
  /failed to bind host port (?:for )?(?:\[[^\]\s]+\]|[\d.]+):(\d+)(?::\S+)?\/(?:tcp|udp): address already in use/giu,
] as const;

export const classifyPublishRefusal = (
  body: string,
  pinnedHostPorts: ReadonlySet<PortNumber>,
): PublishRefusal | undefined => {
  if (pinnedHostPorts.size === 0) return undefined;
  for (const [reason, patterns] of [
    ["permission-denied", permissionRefusals],
    ["occupied", occupiedRefusals],
  ] as const) {
    const ports = new Set<PortNumber>();
    let unprivilegedPortStart: number | undefined;
    for (const pattern of patterns) {
      for (const [, captured, threshold] of body.matchAll(pattern)) {
        const port = Number(captured);
        if (!pinnedHostPorts.has(port)) continue;
        ports.add(port);
        const start = Number(threshold);
        if (Number.isSafeInteger(start)) unprivilegedPortStart ??= start;
      }
    }
    const [first, ...rest] = [...ports].sort((a, b) => a - b);
    if (first === undefined) continue;
    return {
      reason,
      hostPorts: [first, ...rest],
      ...(unprivilegedPortStart === undefined ? {} : { unprivilegedPortStart }),
    };
  }
  return undefined;
};
