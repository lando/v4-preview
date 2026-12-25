import { basename } from "node:path";
import type { ApprovalDetail, ApprovalText } from "@lando/landofile/approval-text";
import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import { commandText, filled, folderLine, written } from "@lando/landofile/host-code-text";
import type { BuildSecretPlan, SecretFilePlan, ValidationIssuePath } from "@lando/sdk/schema";
import type { OutsideApproval } from "./outside-files.ts";

const serviceList = (text: ApprovalText, names: readonly string[]) =>
  `${names.length === 1 ? "service" : "services"} ${names.map(text.quoted).join(", ")}`;

/** `outside` is missing while nobody can tell where the path leads. */
const hostPlace = (text: ApprovalText, source: string, outside: OutsideApproval | undefined) => {
  const place = outside !== undefined && "target" in outside.leadsTo ? outside.leadsTo.target : source;
  return {
    place,
    writtenAs:
      outside === undefined || outside.path === place
        ? []
        : [`  The project calls it ${text.quoted(outside.path)}, which leads there.`],
  };
};

const ENGINE_SOCKET = /^(?:(?:docker|podman|containerd)[\w.-]*\.sock|docker_engine)$/u;

const socketLines = (place: string, isSocket: boolean): readonly string[] =>
  ENGINE_SOCKET.test(basename(place))
    ? [
        "  This socket controls a container engine. It gives the service almost full",
        "  control of this computer, even when it is read-only.",
      ]
    : isSocket || place.endsWith(".sock")
      ? ["  This is a socket, so the service can talk to the program behind it."]
      : [];

export interface MountFacts {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export const mountDetail = (
  text: ApprovalText,
  service: string,
  { source, target, readOnly }: MountFacts,
  outside?: OutsideApproval,
  isSocket = false,
): ApprovalDetail => {
  const { place, writtenAs } = hostPlace(text, source, outside);
  return [
    `Let service ${text.quoted(service)} ${readOnly ? "read" : "read and change"} ${text.quoted(place)}`,
    `  The service sees it as ${text.quoted(target)}.`,
    ...socketLines(place, isSocket),
    ...writtenAs,
  ];
};

type SecretGrant = readonly [service: string, grant: SecretFilePlan | BuildSecretPlan];

/** Who may read it in the container is said only when it isn't the usual owner and mode. */
const secretGrant = (text: ApprovalText, subject: string, { uid, gid, mode, ...grant }: SecretGrant[1]) => {
  const access = [
    ...(uid ? [`user ${uid}`] : []),
    ...(gid ? [`group ${gid}`] : []),
    ...(mode === undefined || mode === 0o444 ? [] : [`mode ${mode.toString(8).padStart(4, "0")}`]),
  ];
  return `  ${subject} sees it as ${
    "target" in grant ? text.quoted(grant.target) : `${text.quoted(grant.id)} while its image is built`
  }${access.length === 0 ? "" : ` (${access.join(", ")})`}.`;
};

export const secretFileDetail = (
  text: ApprovalText,
  source: string,
  grants: readonly SecretGrant[],
  outside?: OutsideApproval,
): ApprovalDetail => {
  const services = [...new Set(grants.map(([service]) => service))];
  const { place, writtenAs } = hostPlace(text, source, outside);
  return [
    `Let ${services.length === 0 ? "the app" : serviceList(text, services)} read ${text.quoted(place)}`,
    ...grants.map(([service, grant]) =>
      secretGrant(text, services.length === 1 ? "The service" : `Service ${text.quoted(service)}`, grant),
    ),
    ...writtenAs,
  ];
};

const securityEffect = (service: string, setting: string): string => {
  switch (setting) {
    case "privileged":
      return `Give service ${service} almost full control of this computer`;
    case "cap_add":
      return `Give service ${service} extra system powers on this computer`;
    case "cap_drop":
      return `Take system powers away from service ${service}`;
    case "security_opt":
      return `Change the limits that keep service ${service} apart from this computer`;
    case "gpus":
      return `Let service ${service} use this computer's graphics cards`;
    default:
      return `Let service ${service} use devices of this computer`;
  }
};

/** `path` is `services.<name>.<setting>`. */
export const containerSecurityDetail = (
  text: ApprovalText,
  path: ValidationIssuePath,
  value: unknown,
  sites: InvocationProgram,
): ApprovalDetail => {
  const [, service, ...setting] = path;
  return [
    securityEffect(text.quoted(String(service)), String(setting[0])),
    ...text.lines(`${setting.join(".")}: ${written(filled(value, path, sites))}`),
  ];
};

/** `path` is where `sites` place the command. */
export const readinessDetail = (
  text: ApprovalText,
  service: string,
  command: unknown,
  path: ValidationIssuePath = [],
  sites: InvocationProgram = [],
): ApprovalDetail => [
  `Run while service ${text.quoted(service)} starts, again and again, to see when it is ready`,
  ...(command === undefined
    ? ["  Lando can't tell which command."]
    : [...text.lines(commandText(command, path, sites)), folderLine(text, undefined, "app")]),
];

/** Without `services`, nobody has planned yet which ones use the agent. */
export const agentDetail = (
  text: ApprovalText,
  agent: "ssh" | "gpg",
  services: readonly string[] | undefined,
  socket: string | undefined,
): ApprovalDetail => {
  const who = services === undefined ? "the app's services" : serviceList(text, services);
  const they = services?.length === 1 ? "It" : "They";
  return [
    `Let ${who} ${agent === "ssh" ? "sign in with your SSH keys" : "sign and decrypt with your GPG keys"}`,
    agent === "ssh"
      ? `  ${they} can sign in as you, but can't copy the keys.`
      : `  ${they} can sign as you and read what is encrypted for you, but can't copy the keys.`,
    ...(socket === undefined ? [] : [`  This uses the agent at ${text.quoted(socket)}.`]),
  ];
};

export const routerBindDetail = (text: ApprovalText, address: unknown): ApprovalDetail => [
  "Open the app to other computers on your network",
  ...text.lines(`router.bindAddress: ${written(address)}`),
  "  This has no effect here: only your own Lando config can do it.",
];
