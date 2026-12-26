import type { DataRootState } from "@lando/container-runtime/data-root-state";
import type { RouterFallbackReason } from "@lando/sdk/schema";
import type { AcquisitionNotice } from "./port-acquisition-notices.ts";
import {
  type OccupancyHolderIdentity,
  type OccupancyHolderKind,
  classifyOccupancyHolder,
} from "./preferred-host-ports-holders.ts";
import type { ProxyPaths } from "./proxy-types.ts";
import { LANDO_SOCKET_PROXY_HOLDER_LABEL, isLandoSocketProxyUnit } from "./socket-proxy-helper.ts";

const SKIP_SYSTEMD_UNITS = new Set([
  "containerd",
  "crio",
  "dbus",
  "docker",
  "podman",
  "ssh",
  "sshd",
  "systemd-logind",
  "systemd-networkd",
  "systemd-resolved",
]);

const HOLDER_LABEL = {
  apache: "Apache",
  caddy: "Caddy",
  ddev: "DDEV",
  docksal: "Docksal",
  iis: "IIS",
  lando3: "Lando v3",
  nginx: "nginx",
} as const satisfies Record<Exclude<OccupancyHolderKind, "unknown">, string>;

export type OccupiedPeerHolder =
  | {
      readonly kind: "container";
      readonly containerName: string;
      readonly dataRoot?: string;
      readonly dataRootState: DataRootState;
    }
  | {
      readonly kind: "runtime";
      readonly dataRoot?: string;
      readonly dataRootState: DataRootState;
    };

export type OccupiedPortHolderFields = {
  readonly holder: string;
  readonly holderPid: number;
  readonly holderCmdline?: string;
  readonly holderSystemdUnit?: string;
};

export type OccupiedPortWarningInput = {
  readonly preferred: number;
  readonly chosen: number;
  readonly kind: OccupancyHolderKind;
  readonly identity?: OccupancyHolderIdentity;
  readonly systemdUnit?: string;
  readonly socketProxyMarked?: boolean;
  readonly peer?: OccupiedPeerHolder;
};

export const systemdServiceFromCgroup = (cgroup: string): string | undefined => {
  const match = /\/([A-Za-z0-9:_.\\@-]+)\.service(?:[/\n]|$)/u.exec(cgroup);
  const name = match?.[1];
  if (name === undefined) return undefined;
  const template = name.split("@")[0] ?? name;
  if (SKIP_SYSTEMD_UNITS.has(name) || SKIP_SYSTEMD_UNITS.has(template)) return undefined;
  return name;
};

export const fieldsFromPortHolder = (
  holder: { readonly comm: string; readonly pid: number; readonly cmdline?: string },
  systemdUnit?: string,
): OccupiedPortHolderFields => ({
  holder: holder.comm,
  holderPid: holder.pid,
  ...(holder.cmdline === undefined ? {} : { holderCmdline: holder.cmdline }),
  ...(systemdUnit === undefined ? {} : { holderSystemdUnit: systemdUnit }),
});

const processLabel = (identity: OccupancyHolderIdentity | undefined): string | undefined => {
  const comm = identity?.comm;
  const pid = identity?.pid;
  const hasComm = comm !== undefined && comm.length > 0;
  if (hasComm && pid !== undefined) return `process "${comm}" (pid ${String(pid)})`;
  if (hasComm) return `process "${comm}"`;
  if (pid !== undefined) return `pid ${String(pid)}`;
  return undefined;
};

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

const peerRootNote = (dataRoot: string | undefined, state: DataRootState): string =>
  dataRoot === undefined ? "" : ` (data root ${dataRoot}, ${state})`;

const peerPhrase = (peer: OccupiedPeerHolder): string => {
  switch (peer.kind) {
    case "container":
      return `Lando container ${peer.containerName}${peerRootNote(peer.dataRoot, peer.dataRootState)}`;
    case "runtime":
      return `another Lando install's runtime${peerRootNote(peer.dataRoot, peer.dataRootState)}`;
    default:
      return assertNever(peer);
  }
};

const occupantPhrase = (input: OccupiedPortWarningInput): string => {
  if (input.socketProxyMarked === true && isLandoSocketProxyUnit(input.systemdUnit)) {
    return ` by ${LANDO_SOCKET_PROXY_HOLDER_LABEL}`;
  }
  if (input.peer !== undefined) return ` by ${peerPhrase(input.peer)}`;
  if (input.kind !== "unknown") return ` by ${HOLDER_LABEL[input.kind]}`;
  const process = processLabel(input.identity);
  if (process !== undefined) return ` by ${process}`;
  if (input.systemdUnit !== undefined) return ` by ${input.systemdUnit}.service`;
  return "";
};

const ALTERNATE_URL_HELP = "The alternate URL is available; run lando info to see it.";

const formatOccupiedPortHop = (input: OccupiedPortWarningInput): string =>
  `Port ${String(input.preferred)} is in use${occupantPhrase(input)}; using ${String(input.chosen)}.`;

export const formatOccupiedPortWarning = (input: OccupiedPortWarningInput): string =>
  `${formatOccupiedPortHop(input)} ${ALTERNATE_URL_HELP}`;

export type OccupiedPortProbe = {
  readonly socketProxyMarked?: boolean;
  readonly holder?: string;
  readonly holderPid?: number;
  readonly holderCmdline?: string;
  readonly holderSystemdUnit?: string;
  readonly peer?: OccupiedPeerHolder;
};

const portWarningInput = (
  preferred: number,
  chosen: number,
  probe: OccupiedPortProbe,
): OccupiedPortWarningInput => ({
  preferred,
  chosen,
  kind: classifyOccupancyHolder({
    ...(probe.holder === undefined ? {} : { comm: probe.holder }),
    ...(probe.holderCmdline === undefined ? {} : { cmdline: probe.holderCmdline }),
  }),
  identity: {
    ...(probe.holder === undefined ? {} : { comm: probe.holder }),
    ...(probe.holderPid === undefined ? {} : { pid: probe.holderPid }),
  },
  ...(probe.holderSystemdUnit === undefined ? {} : { systemdUnit: probe.holderSystemdUnit }),
  ...(probe.socketProxyMarked === undefined ? {} : { socketProxyMarked: probe.socketProxyMarked }),
  ...(probe.peer === undefined ? {} : { peer: probe.peer }),
});

export const warningFromHolder = (preferred: number, chosen: number, probe: OccupiedPortProbe): string =>
  formatOccupiedPortWarning(portWarningInput(preferred, chosen, probe));

type SchemePortSelection = {
  readonly preferred: number;
  readonly chosen: number;
  readonly reason: RouterFallbackReason | undefined;
  readonly holder: OccupiedPortProbe;
  readonly skipPermissionDetail?: boolean;
  readonly engineRefusal?: boolean;
};

export const fallbackPortNotices = ({
  bindAddress,
  platform,
  http,
  https,
}: {
  readonly bindAddress: string;
  readonly platform?: ProxyPaths["platform"];
  readonly http: SchemePortSelection;
  readonly https: SchemePortSelection;
}): readonly AcquisitionNotice[] => {
  if (http.chosen === http.preferred && https.chosen === https.preferred) return [];

  const occupied: string[] = [];
  const selections: string[] = [];
  let permissionExplained = false;
  for (const [scheme, { preferred, chosen, reason, holder, skipPermissionDetail, engineRefusal }] of [
    ["HTTP", http],
    ["HTTPS", https],
  ] as const) {
    if (chosen === preferred) {
      selections.push(`${scheme} stays on port ${chosen}.`);
      continue;
    }
    const selectedPort = `Using ${scheme} port ${chosen}.`;
    switch (reason) {
      case "occupied":
        occupied.push(formatOccupiedPortHop(portWarningInput(preferred, chosen, holder)));
        break;
      case "permission-denied":
        if (engineRefusal) {
          selections.push(
            `The container engine refused to publish ${scheme} port ${preferred} on ${bindAddress}; using ${chosen}.`,
          );
          permissionExplained = true;
        } else if (skipPermissionDetail) {
          selections.push(selectedPort);
        } else {
          selections.push(
            platform === "darwin"
              ? `macOS lets only an administrator bind ${scheme} port ${preferred} on ${bindAddress}; using ${chosen}.`
              : `The host refused to let Lando bind ${scheme} port ${preferred} on ${bindAddress}; using ${chosen}.`,
          );
          permissionExplained = true;
        }
        break;
      case "unknown":
      case "retained":
      case undefined:
        selections.push(selectedPort);
        break;
      default: {
        const unexpected: never = reason;
        throw new TypeError(`Unexpected fallback reason: ${unexpected}`);
      }
    }
  }
  if (occupied.length > 0) {
    return [
      { kind: "occupied", message: [...occupied, ...selections].join("\n"), remediation: ALTERNATE_URL_HELP },
    ];
  }
  const message = permissionExplained
    ? selections.join("\n")
    : `Using ports ${http.chosen} and ${https.chosen}.`;
  return [{ kind: "info", message: `${message} ${ALTERNATE_URL_HELP}` }];
};
