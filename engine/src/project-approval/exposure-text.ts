import { approvalDetail, exactText, quoted } from "@lando/landofile/approval-text";
import { commandLines } from "@lando/landofile/host-code-text";
import type { BuildSecretPlan, SecretFilePlan, ValidationIssuePath } from "@lando/sdk/schema";
import type { OutsideApproval } from "./outside-files.ts";

const serviceList = (names: readonly string[]) =>
  `${names.length === 1 ? "service" : "services"} ${names.map(quoted).join(", ")}`;

const writtenAs = ({ path, leadsTo }: OutsideApproval): readonly string[] =>
  "target" in leadsTo && leadsTo.target !== path
    ? [`  The project calls it ${quoted(path)}, which leads there.`]
    : [];

/** `outside` is missing while nobody can tell where the path leads. */
export const mountDetail = (
  service: string,
  {
    source,
    target,
    readOnly,
  }: { readonly source: string; readonly target: string; readonly readOnly: boolean },
  outside?: OutsideApproval,
): string => {
  const place = outside !== undefined && "target" in outside.leadsTo ? outside.leadsTo.target : source;
  return approvalDetail(
    `Let service ${quoted(service)} ${readOnly ? "read" : "read and change"} ${quoted(place)}`,
    `  It is ${quoted(target)} in the container.`,
    ...(outside === undefined ? [] : writtenAs(outside)),
  );
};

type SecretGrant = readonly [service: string, grant: SecretFilePlan | BuildSecretPlan];

/** Who may read it in the container is said only when it isn't the usual owner and mode. */
const secretGrant = ([service, { uid, gid, mode, ...grant }]: SecretGrant): string => {
  const where =
    "target" in grant
      ? `gets it as ${quoted(grant.target)}`
      : `gets it as ${quoted(grant.id)} while its image is built`;
  const access = [
    ...(uid ? [`user ${uid}`] : []),
    ...(gid ? [`group ${gid}`] : []),
    ...(mode === undefined || mode === 0o444 ? [] : [`mode ${mode.toString(8).padStart(4, "0")}`]),
  ];
  return `  ${quoted(service)} ${where}${access.length === 0 ? "" : ` (${access.join(", ")})`}.`;
};

export const secretFileDetail = (
  source: string,
  grants: readonly SecretGrant[],
  outside?: OutsideApproval,
): string => {
  const services = [...new Set(grants.map(([service]) => service))];
  const place = outside !== undefined && "target" in outside.leadsTo ? outside.leadsTo.target : source;
  return approvalDetail(
    `Let ${services.length === 0 ? "the app" : serviceList(services)} read ${quoted(place)}`,
    ...grants.map(secretGrant),
    ...(outside === undefined ? [] : writtenAs(outside)),
  );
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
export const containerSecurityDetail = (path: ValidationIssuePath, value: unknown): string => {
  const [, service, ...setting] = path;
  return approvalDetail(
    securityEffect(quoted(String(service)), String(setting[0])),
    ...exactText(`${setting.join(".")}: ${typeof value === "string" ? value : JSON.stringify(value)}`),
  );
};

export const readinessDetail = (service: string, command: unknown): string =>
  approvalDetail(
    `Run while service ${quoted(service)} starts, again and again, to see when it is ready`,
    ...(command === undefined ? ["  Lando can't tell which command."] : commandLines(command)),
  );

/** Without `services`, nobody has planned yet which ones use the agent. */
export const agentDetail = (
  agent: "ssh" | "gpg",
  services: readonly string[] | undefined,
  socket: string | undefined,
): string =>
  approvalDetail(
    `Let ${services === undefined ? "every service that uses it" : serviceList(services)} use your ${agent === "ssh" ? "SSH" : "GPG"} agent`,
    agent === "ssh"
      ? "  It can sign in as you wherever your SSH keys work. It can't read the keys."
      : "  It can sign and decrypt with your GPG keys. It can't read the keys.",
    ...(socket === undefined ? [] : [`  Through the socket ${quoted(socket)}.`]),
  );

export const routerBindDetail = (address: unknown): string =>
  approvalDetail(
    "Ask to open the app's addresses to other machines",
    ...exactText(`router.bindAddress: ${typeof address === "string" ? address : JSON.stringify(address)}`),
    "  Lando takes this address only from your own config, so a yes opens nothing.",
  );
