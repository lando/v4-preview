import { dataRootRefusal } from "@lando/container-runtime/native-ownership";
import { LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { absurd } from "effect";
import { type HelperNotice, noticeText } from "./port-acquisition-notices.ts";

export const SOCKET_PROXY_UNIT_PATHS = [
  "/etc/systemd/system/lando-proxy-http.socket",
  "/etc/systemd/system/lando-proxy-http.service",
  "/etc/systemd/system/lando-proxy-https.socket",
  "/etc/systemd/system/lando-proxy-https.service",
] as const;
export const SOCKET_PROXY_POLKIT_PATH = "/etc/polkit-1/rules.d/10-lando-proxy.rules";
const SOCKET_PROXY_MARKER = "lando-proxy-socket-helper";
const SOCKET_PROXY_OWNER_KEY = "lando-data-root";

/** Elevated script exit when flock is missing. Distinct from ownership mismatch (3). */
export const SOCKET_PROXY_EXIT_NEEDS_FLOCK = 4 as const;
/** Elevated script exit when an artifact path is a symlink. */
export const SOCKET_PROXY_EXIT_SYMLINK = 5 as const;
/** Elevated script exit when ownership/digest recheck fails. */
export const SOCKET_PROXY_EXIT_FOREIGN = 3 as const;

export const socketProxyUnitHeader = (canonicalUserDataRoot: string): string =>
  `# ${SOCKET_PROXY_MARKER}\n# ${SOCKET_PROXY_OWNER_KEY}: ${JSON.stringify(canonicalUserDataRoot)}`;

export const socketProxyPolkitHeader = (canonicalUserDataRoot: string): string =>
  `// ${SOCKET_PROXY_MARKER}\n// ${SOCKET_PROXY_OWNER_KEY}: ${JSON.stringify(canonicalUserDataRoot)}`;

const stampLinePattern = /^(?:#|\/\/) lando-data-root:\s*/u;

type SocketProxyStampParse =
  | { readonly kind: "none" }
  | { readonly kind: "ok"; readonly root: string }
  | { readonly kind: "malformed" };

/**
 * Parses owner stamps. Multiple stamps, non-JSON, non-string, or non-absolute roots are malformed.
 * Unattributed (no stamp line) is distinct and returned as none.
 */
const parseSocketProxyOwnerStamp = (content: string): SocketProxyStampParse => {
  const stamps = content.split("\n").filter((line) => stampLinePattern.test(line));
  if (stamps.length === 0) return { kind: "none" };
  if (stamps.length !== 1) return { kind: "malformed" };
  const stamp = stamps[0];
  if (stamp === undefined) return { kind: "malformed" };
  try {
    const value: unknown = JSON.parse(stamp.replace(stampLinePattern, ""));
    if (typeof value !== "string" || !value.startsWith("/")) return { kind: "malformed" };
    return { kind: "ok", root: value };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "malformed" };
    throw error;
  }
};

/** Whether a systemd unit file carries Lando's exact socket-helper ownership marker line. */
export const isMarkedSocketProxyUnit = (content: string): boolean =>
  content
    .split("\n")
    .some((line) => line === `# ${SOCKET_PROXY_MARKER}` || line === `// ${SOCKET_PROXY_MARKER}`);

/** Owner root when the stamp is well-formed and absolute; otherwise undefined. */
export const socketProxyOwnerRoot = (content: string): string | undefined => {
  const parsed = parseSocketProxyOwnerStamp(content);
  return parsed.kind === "ok" ? parsed.root : undefined;
};

export type SocketProxyArtifactClassification =
  | { readonly kind: "absent" }
  | { readonly kind: "owned" }
  | { readonly kind: "unmarked" }
  | {
      readonly kind: "foreign";
      readonly reason: "other-root" | "missing-root" | "unattributed" | "mixed";
      readonly ownerRoot?: string;
    };

/**
 * Classifies the systemd unit files, which are world-readable and are the ownership record; the polkit
 * rule is often readable only by root, so only the privileged install and removal scripts check its stamp.
 * null means absent; undefined means present but unreadable. Partial owned sets remain removable.
 * Malformed or non-absolute stamps are mixed (never unattributed).
 */
export const classifySocketProxyArtifacts = (
  contents: readonly (string | null | undefined)[],
  currentRoot: string,
  existingRoots: readonly string[],
): SocketProxyArtifactClassification => {
  const present = contents.filter((content) => content !== null);
  if (present.length === 0) return { kind: "absent" };
  if (present.some((content) => content === undefined)) return { kind: "foreign", reason: "mixed" };
  const readable = present.filter((content): content is string => content !== undefined);
  const marked = readable.filter(isMarkedSocketProxyUnit);
  if (marked.length === 0) return { kind: "unmarked" };
  if (marked.length !== present.length) return { kind: "foreign", reason: "mixed" };
  const stamps = marked.map(parseSocketProxyOwnerStamp);
  if (stamps.some((stamp) => stamp.kind === "malformed")) {
    return { kind: "foreign", reason: "mixed" };
  }
  const owners = stamps.map((stamp) => (stamp.kind === "ok" ? stamp.root : undefined));
  const distinct = new Set(owners);
  if (distinct.size !== 1) return { kind: "foreign", reason: "mixed" };
  const ownerRoot = owners[0];
  if (ownerRoot === undefined) return { kind: "foreign", reason: "unattributed" };
  if (ownerRoot === currentRoot) return { kind: "owned" };
  return {
    kind: "foreign",
    reason: existingRoots.includes(ownerRoot) ? "other-root" : "missing-root",
    ownerRoot,
  };
};

export const SOCKET_PROXY_MANUAL_REMOVAL_COMMANDS = [
  "sudo systemctl disable --now lando-proxy-http.socket lando-proxy-https.socket lando-proxy-http.service lando-proxy-https.service",
  `sudo rm -f ${[...SOCKET_PROXY_UNIT_PATHS, SOCKET_PROXY_POLKIT_PATH].join(" ")}`,
  "sudo systemctl daemon-reload",
].join("\n");

type SocketProxyNoticeStyle = "brief" | "commands";

/**
 * User-facing notice for a foreign/unmarked helper.
 * `brief` is for start/ensure (no removal recipe). `commands` is for configure/doctor.
 */
export const foreignHelperNotice = (
  classification: Extract<SocketProxyArtifactClassification, { kind: "foreign" | "unmarked" }>,
  style: SocketProxyNoticeStyle,
): HelperNotice => {
  const brief = style === "brief";
  if (classification.kind === "unmarked")
    return {
      kind: "helper",
      reason: "unmarked",
      message:
        "Lando cannot use the port helper on this host because its systemd unit files were not created by Lando." +
        (brief ? "" : " Lando leaves them alone and uses fallback ports."),
    };
  const base = { kind: "helper", reason: classification.reason } as const;
  switch (classification.reason) {
    case "other-root": {
      const { message, remediation } = dataRootRefusal({
        kind: "router",
        nativeName: "socket proxy on ports 80 and 443",
        labels:
          classification.ownerRoot === undefined
            ? undefined
            : { [LANDO_DATA_ROOT_LABEL]: classification.ownerRoot },
      });
      return brief
        ? { ...base, message }
        : { ...base, message: `${message} This installation uses fallback ports.`, remediation };
    }
    case "missing-root":
      return {
        ...base,
        message: brief
          ? `Lando cannot use the port helper left by a removed Lando install (${classification.ownerRoot}).`
          : `Lando cannot use the port helper left by a Lando install that no longer exists (${classification.ownerRoot}).`,
        remediation: brief
          ? "Run `lando setup` to take it over."
          : `Run \`lando setup\` to replace it, or remove it yourself:\n${SOCKET_PROXY_MANUAL_REMOVAL_COMMANDS}`,
      };
    case "unattributed":
      return {
        ...base,
        message: brief
          ? "Lando cannot use the port helper from an older Lando build."
          : "Lando cannot use the port helper from an older Lando build that did not record which install owns it.",
        remediation: brief
          ? "Run `lando setup` to take it over."
          : `If no other Lando install on this host uses it, run \`lando setup\` interactively to replace it, or remove it yourself:\n${SOCKET_PROXY_MANUAL_REMOVAL_COMMANDS}`,
      };
    case "mixed":
      return {
        ...base,
        message: brief
          ? "The socket proxy on ports 80 and 443 needs a manual check."
          : "The socket proxy files on this host disagree about which Lando install owns them, or could not be read. Lando will not change them.",
        remediation: brief
          ? "Run `lando doctor` for details."
          : `Check them, then remove them yourself if no install uses them:\n${SOCKET_PROXY_MANUAL_REMOVAL_COMMANDS}`,
      };
    default:
      return absurd(classification.reason);
  }
};

export const foreignSocketProxyNotice = (
  classification: SocketProxyArtifactClassification,
  style: SocketProxyNoticeStyle,
): string =>
  classification.kind === "foreign" || classification.kind === "unmarked"
    ? noticeText(foreignHelperNotice(classification, style))
    : "";

/** SHA-256 hex of UTF-8 content; used to pin classified prior state into elevated scripts. */
export const socketProxyContentDigest = (content: string): string => {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(content);
  return hash.digest("hex");
};

export const LANDO_SOCKET_PROXY_HOLDER_LABEL = "another Lando install's socket proxy" as const;

/** True only when the holder is a Lando proxy unit (not truncated systemd-socket-proxyd comm). */
export const isLandoSocketProxyUnit = (unit: string | undefined): boolean =>
  unit?.startsWith("lando-proxy-") === true;
