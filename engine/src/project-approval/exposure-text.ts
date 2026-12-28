import { basename } from "node:path";
import type { ApprovalDetail, ApprovalText } from "@lando/landofile/approval-text";
import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import { commandText, filled, folderLine, written } from "@lando/landofile/host-code-text";
import type { BuildSecretPlan, SecretFilePlan, ValidationIssuePath } from "@lando/sdk/schema";
import { seccompProfile } from "../planner/seccomp-profiles.ts";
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
        "  This socket controls a container engine.",
        "  It gives the service almost full control of this computer, even read-only.",
      ]
    : isSocket || place.endsWith(".sock")
      ? ["  This is a socket, so the service can talk to the program behind it."]
      : [];

export interface MountFacts {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly excludes?: readonly string[] | undefined;
}

export const mountDetail = (
  text: ApprovalText,
  service: string,
  { source, target, readOnly, excludes = [] }: MountFacts,
  outside?: OutsideApproval,
  isSocket = false,
): ApprovalDetail => {
  const { place, writtenAs } = hostPlace(text, source, outside);
  return [
    `Let service ${text.quoted(service)} ${readOnly ? "read" : "read and change"} ${text.quoted(place)}`,
    `  The service sees it as ${text.quoted(target)}.`,
    ...(excludes.length === 0 ? [] : [`  Not included: ${excludes.map(text.quoted).join(", ")}.`]),
    ...socketLines(place, isSocket),
    ...writtenAs,
  ];
};

type SecretGrant = readonly [service: string, grant: SecretFilePlan | BuildSecretPlan];

const secretGrant = (text: ApprovalText, subject: string, grant: SecretGrant[1]) =>
  `  ${subject} sees it as ${
    "target" in grant ? text.quoted(grant.target) : `${text.quoted(grant.id)} while its image is built`
  }.`;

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
    case "security_opt":
      return `Change the limits that keep service ${service} apart from this computer`;
    case "gpus":
      return `Let service ${service} use this computer's graphics cards`;
    case "logging":
      return `Let the container engine on this computer send the output of service ${service} to another place`;
    default:
      return `Let service ${service} use devices of this computer`;
  }
};

/** `path` is `services.<name>.<setting>`. */
export interface SecuritySetting {
  readonly path: ValidationIssuePath;
  readonly value: unknown;
}

/** A setting that needs an approval, then those that change what it gives. */
export type SecuritySettings = readonly [SecuritySetting, ...SecuritySetting[]];

export const containerSecurityDetail = (
  text: ApprovalText,
  settings: SecuritySettings,
  sites: InvocationProgram,
): ApprovalDetail => {
  const [{ path, value }] = settings;
  const [, service, setting] = path;
  const options: readonly unknown[] = setting === "security_opt" && Array.isArray(value) ? value : [];
  return [
    securityEffect(text.quoted(String(service)), String(setting)),
    ...settings.flatMap((shown) =>
      text.lines(`${shown.path.slice(2).join(".")}: ${written(filled(shown.value, shown.path, sites))}`),
    ),
    ...options.flatMap((option) => {
      const profile = seccompProfile(option);
      return profile?.kind === "file"
        ? [`  Lando asks again when ${text.quoted(profile.path)} changes.`]
        : [];
    }),
  ];
};

/** Without a `service`, every service of the app gets the values. */
export const envFileDetail = (
  text: ApprovalText,
  service: string | undefined,
  source: string,
  outside?: OutsideApproval,
): ApprovalDetail => {
  const { place, writtenAs } = hostPlace(text, source, outside);
  return [
    `Let ${service === undefined ? "every service of the app" : `service ${text.quoted(service)}`} read ${text.quoted(place)}`,
    "  Its values become environment variables in the container.",
    ...writtenAs,
  ];
};

export const buildContextDetail = (
  text: ApprovalText,
  service: string,
  source: string,
  outside?: OutsideApproval,
): ApprovalDetail => {
  const { place, writtenAs } = hostPlace(text, source, outside);
  return [
    `Build the image of service ${text.quoted(service)} from ${text.quoted(place)}`,
    "  The image can get every file in that folder.",
    ...writtenAs,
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

/** An approval does not cover which services use the agent, so the text names none. */
export const agentDetail = (
  text: ApprovalText,
  agent: "ssh" | "gpg",
  socket: string | undefined,
): ApprovalDetail => [
  `Let the app's services ${agent === "ssh" ? "sign in with your SSH keys" : "sign and decrypt with your GPG keys"}`,
  agent === "ssh"
    ? "  They can sign in as you, but can't copy the keys."
    : "  They can sign as you and read what is encrypted for you, but can't copy the keys.",
  ...(socket === undefined ? [] : [`  This uses the agent at ${text.quoted(socket)}.`]),
];
