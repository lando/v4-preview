import { lstatSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { parseCertificate } from "./host-trust.ts";
import { type NssDatabase, SYSTEM_NSS_DATABASE } from "./nss-databases.ts";
import { type NssStore, inspectNssStore, nssDisplayText, usableNssLabel } from "./nss-store.ts";
import { mkcertNickname } from "./nss-trust.ts";
import { quote, runCommand } from "./uninstall-command.ts";

type PresentStore = Extract<NssStore, { kind: "present" }>;

const safeToName = (database: NssDatabase, store: PresentStore): boolean =>
  usableNssLabel(store) && nssDisplayText(database.dir) === database.dir;

const removalCommand = (database: NssDatabase, store: PresentStore): string => {
  const nickname = quote(store.label);
  const both = store.legacy !== "missing" && store.modern !== "missing";
  // `certutil -D` deletes one trust record. Neutralize the legacy record first if both exist.
  // Do not expose pkcs11.txt, where a browser can name libraries for NSS to load.
  // Keep Snap's `current` path and pass an empty password file to prevent terminal prompts.
  const cert = quote(posix.join(database.dir, "cert9.db"));
  const key = quote(posix.join(database.dir, "key4.db"));
  const clear = both
    ? `NSS_TRUST_TYPE=NSS certutil -M -d "sql:$db" -f /dev/null -n ${nickname} -t ,, && `
    : "";
  return `(unset NSS_TRUST_TYPE && db=$(mktemp -d) && trap 'rm -r "$db"' EXIT && ln -s ${cert} "$db/cert9.db" && ln -s ${key} "$db/key4.db" && ${clear}certutil -D -d "sql:$db" -f /dev/null -n ${nickname})`;
};

type Classification =
  | { readonly kind: "clean" }
  | { readonly kind: "user-owned" }
  | { readonly kind: "removable"; readonly command: string }
  | { readonly kind: "unresolved"; readonly reason: string };

const nssLocked = (reason: string): boolean => /\b(?:locked|busy)\b/iu.test(reason);
const LOCKED = "the browser certificate database is locked; close the browser";

export const removalFailure = (diagnostic: string): string =>
  /timed out/iu.test(diagnostic)
    ? "removing the certificate took too long; close the browser"
    : nssLocked(diagnostic)
      ? LOCKED
      : diagnostic.includes("SEC_ERROR_BAD_PASSWORD") || diagnostic.includes("SEC_ERROR_TOKEN_NOT_LOGGED_IN")
        ? "the certificate database requires a password; use the browser's certificate settings"
        : "Lando could not remove the certificate; check the browser's certificate settings";

const trustsRoot = (store: Extract<NssStore, { kind: "absent" }>): boolean =>
  [store.legacy, store.modern].some((trust) => trust === "trusted" || trust === "unsigned-trust");

const unresolved = (reason: string): Classification => ({ kind: "unresolved", reason });

const classifyNssRemoval = (database: NssDatabase, store: NssStore, nickname: string): Classification => {
  switch (store.kind) {
    case "absent":
      // A second, neutralized trust record may remain after removal. It grants no trust.
      return trustsRoot(store)
        ? unresolved(
            "a trust entry remains without its certificate; check the browser's certificate settings",
          )
        : { kind: "clean" };
    case "unreadable":
      return unresolved(
        nssLocked(store.reason) ? LOCKED : "Lando could not read the browser certificate database",
      );
    case "present":
      if (store.label !== nickname) return { kind: "user-owned" };
      return safeToName(database, store)
        ? { kind: "removable", command: removalCommand(database, store) }
        : unresolved(
            "Lando cannot safely name the certificate; review it in the browser's certificate settings",
          );
    default:
      return store satisfies never;
  }
};

const unavailable = "Lando could not safely locate the recorded browser certificate database";

/** An old XDG/profile location may leave the inventory. Trust no aliases outside the inventory. */
export const standaloneNssDatabase = (
  dir: string,
): NssDatabase | Extract<Classification, { readonly kind: "clean" | "unresolved" }> => {
  if (dir === "/" || dir === "/etc" || dir.startsWith("/etc/")) {
    return { kind: "unresolved", reason: unavailable };
  }
  try {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      return { kind: "unresolved", reason: unavailable };
    }
    const cert9 = posix.join(dir, "cert9.db");
    const key4 = posix.join(dir, "key4.db");
    const name = nssDisplayText(dir);
    return {
      dir,
      name,
      browser: name,
      inUse: false,
      allowed: (path) => path === dir || path === cert9 || path === key4,
    };
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return { kind: "clean" };
    return { kind: "unresolved", reason: unavailable };
  }
};

export const inspectRecordedNssRemoval = (
  database: NssDatabase,
  pem: string,
  store?: NssStore,
): Classification =>
  database.dir === SYSTEM_NSS_DATABASE
    ? unresolved(unavailable)
    : parseCertificate(pem) === undefined
      ? unresolved("the recorded CA certificate is unreadable")
      : classifyNssRemoval(database, store ?? inspectNssStore(database, pem), mkcertNickname(pem));

const manualCommand = (database: NssDatabase, store: PresentStore): string => {
  if (database.dir !== SYSTEM_NSS_DATABASE) return removalCommand(database, store);
  const dir = `sql:${database.dir}`;
  const nickname = quote(store.label);
  const clear =
    store.legacy !== "missing" && store.modern !== "missing"
      ? `sudo env NSS_TRUST_TYPE=NSS certutil -M -d ${dir} -n ${nickname} -t ,, && `
      : "";
  return `${clear}sudo certutil -D -d ${dir} -n ${nickname}`;
};

export const manualNssRemoval = (database: NssDatabase, store: NssStore): string | undefined => {
  const displayDir = nssDisplayText(database.dir);
  switch (store.kind) {
    case "absent":
      return trustsRoot(store)
        ? `A trust record remains in ${displayDir} without a local CA certificate. Check the browser's certificate settings.`
        : undefined;
    case "unreadable":
      return `Lando could not inspect ${displayDir}: ${nssDisplayText(store.reason)}.`;
    case "present":
      return safeToName(database, store)
        ? runCommand(manualCommand(database, store))
        : `Remove the local CA from ${displayDir} in your browser's certificate settings; Lando cannot safely name the entry in a command.`;
    default:
      return store satisfies never;
  }
};
