/**
 * The uninstall step for the mkcert local CA. Every Lando data root on a host shares one mkcert
 * `CAROOT`, and so does mkcert itself, so Lando cannot prove the CA is its own and never removes it.
 * The step names the exact trust entries mkcert v1.4.4 and Lando's setup created for this CA (mkcert's
 * serial-named anchor and Lando's fixed `lando-local-ca` one) in the stores Lando knows about, and the OS commands that remove them; none of them needs Lando's mkcert binary, which
 * purge deletes. Planning only reads
 * files: the uninstall contract offers no subprocesses.
 *
 * The one entry Lando can prove it made is the system-store anchor its setup wrote, recorded as
 * `ca-mkcert:trust-system-store`. Uninstall offers to remove it (with `--purge --undo`) only while
 * the installed anchor's SHA-256 equals the digest setup recorded; otherwise the step is manual and
 * names the exact commands. `--keep-data` leaves it, since the apps it keeps still serve HTTPS.
 */
import { X509Certificate, createHash } from "node:crypto";
import { type Dirent, existsSync, readFileSync, readdirSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import type { HostMaintenanceContribution } from "@lando/sdk/plugins";
import {
  type HostChangeReceipt,
  type HostChangeStep,
  type HostPlatform,
  type HostUninstallOutcome,
  type HostUninstallStep,
  receiptUndoChange,
} from "@lando/sdk/schema";
import type { HostChangeStepRunner } from "@lando/sdk/services";
import { Effect } from "effect";

import { mkcertCaRoot, protectedMkcertPaths } from "./caroot-location.ts";
import { type HostEnv, locateBundles } from "./homebrew-trust.ts";
import { SYSTEM_NSS_DATABASE, discoverNssDatabases, linuxUninstallNssTargets } from "./nss-databases.ts";
import {
  LANDO_ANCHOR_NAME,
  LINUX_ANCHOR_STORES,
  MACOS_STAGED_ROOT,
  MACOS_SYSTEM_KEYCHAIN,
} from "./system-trust.ts";
import { javaKeystoreCommand } from "./uninstall-java.ts";

export const LOCAL_CA_MAINTAINER_ID = "local-ca";
export const LOCAL_CA_TRUST_STEP_ID = "trust";
const LOCAL_CA_ANCHOR_STEP_ID = "trust-system-store";
const TRUST_SYSTEM_STORE_ID = "ca-mkcert:trust-system-store";

const ROOT_FILE = "rootCA.pem";
const WSL_INTEROP = "/proc/sys/fs/binfmt_misc/WSLInterop";

export interface LocalCaHostAccess {
  readonly env: HostEnv;
  readonly exists: (path: string) => boolean;
  /** File text, or `undefined` when the file does not exist. Other read errors throw. */
  readonly readText: (path: string) => string | undefined;
  /** Subdirectory names, or none when the directory cannot be listed. */
  readonly listDirs: (path: string) => ReadonlyArray<string>;
}

export interface LocalCaIdentity {
  readonly serial: string;
  readonly nickname: string;
  readonly sha1: string;
  readonly sha256: string;
}

/** mkcert names trust entries after the decimal serial (`caUniqueName`). */
export const localCaIdentity = (pem: string): LocalCaIdentity => {
  const certificate = new X509Certificate(pem);
  const serial = BigInt(`0x${certificate.serialNumber}`).toString(10);
  return {
    serial,
    nickname: `mkcert development CA ${serial}`,
    sha1: certificate.fingerprint.replaceAll(":", ""),
    sha256: certificate.fingerprint256,
  };
};

export const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const run = (command: string): string => `Run \`${command}\`.`;

/** The files certutil needs to edit a database in the directory `dir`. */
const databaseFiles = (dir: string): ReadonlyArray<string> =>
  ["cert9.db", "key4.db"].map((file) => posix.join(dir, file));

const isLink = (path: string): Promise<boolean> =>
  lstat(path).then(
    (entry) => entry.isSymbolicLink(),
    () => false,
  );

/** The host the plan describes. */
interface Host {
  readonly platform: HostPlatform;
  readonly access: LocalCaHostAccess;
}

const nssDatabases = async ({ platform, access }: Host): Promise<ReadonlyArray<string>> => {
  if (platform === "win32") return [];
  const home = access.env.HOME;
  if (home === undefined || home === "") return [];
  const profiles = (dir: string) => access.listDirs(dir).map((name) => posix.join(dir, name));
  if (platform === "darwin") {
    return profiles(posix.join(home, "Library", "Application Support", "Firefox", "Profiles")).filter((dir) =>
      access.exists(posix.join(dir, "cert9.db")),
    );
  }
  const targets = await linuxUninstallNssTargets(home, access.env);
  const present = [...targets.databases, ...targets.geckoRoots.flatMap(profiles)].filter((dir) =>
    access.exists(posix.join(dir, "cert9.db")),
  );
  // Only discovery checks where a linked file leads, so a database with one is listed only when discovery finds it.
  const linked = await Promise.all(
    present.map(async (dir) => (await Promise.all(databaseFiles(dir).map(isLink))).includes(true)),
  );
  return present.filter((_, index) => linked[index] === false);
};

/**
 * Remove `nickname` from one database. A user's database is opened through a directory that links only
 * its own files, because NSS loads the modules a sandboxed browser can name in the `pkcs11.txt` beside it.
 */
const nssRemoval = (dir: string, nickname: string): string => {
  if (dir === SYSTEM_NSS_DATABASE) return `sudo certutil -D -d sql:${dir} -n '${nickname}'`;
  const files = databaseFiles(dir).map(quote).join(" ");
  return `(db=$(mktemp -d) && trap 'rm -r "$db"' EXIT && ln -s ${files} "$db" && certutil -D -d "sql:$db" -n '${nickname}')`;
};

const dedupeNssDirs = async (dirs: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const keys = await Promise.all(dirs.map((dir) => realpath(dir).catch(() => posix.join(dir, "."))));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const [index, dir] of dirs.entries()) {
    const key = keys[index] ?? dir;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(dir);
  }
  return unique;
};

const systemStoreCommands = (
  { platform, access }: Host,
  caroot: string,
  ca: LocalCaIdentity,
): ReadonlyArray<string> => {
  switch (platform) {
    case "darwin":
      return [
        run(`sudo security remove-trusted-cert -d ${quote(posix.join(caroot, ROOT_FILE))}`),
        run(`sudo security delete-certificate -Z ${ca.sha1} ${quote(MACOS_SYSTEM_KEYCHAIN)}`),
        ...(access.exists(MACOS_STAGED_ROOT) ? [run(`sudo rm -f ${quote(MACOS_STAGED_ROOT)}`)] : []),
      ];
    case "win32":
      return [
        run(`certutil -user -delstore Root ${ca.sha1}`),
        `If the CA was added for all users, also run \`certutil -delstore Root ${ca.sha1}\` from an elevated prompt.`,
      ];
    case "linux":
    case "wsl": {
      // mkcert's `-install` names the anchor after the CA's serial; Lando's setup uses a fixed name.
      const mkcertName = ca.nickname.replaceAll(" ", "_");
      const anchors = LINUX_ANCHOR_STORES.flatMap((store) =>
        [mkcertName, LANDO_ANCHOR_NAME].map((name) => ({
          refresh: store.refresh.map(quote).join(" "),
          file: posix.join(store.dir, `${name}${store.ext}`),
        })),
      ).filter(({ file }) => access.exists(file));
      const linux =
        anchors.length === 0
          ? ["No anchor file for this CA is in the system trust store."]
          : anchors.map(({ file, refresh }) => run(`sudo rm -f ${quote(file)} && sudo ${refresh}`));
      const windows =
        platform === "wsl" || access.exists(WSL_INTEROP)
          ? [
              `On the Windows side, run \`certutil.exe -user -delstore Root ${ca.sha1}\`; if the CA was added for all users, also run \`certutil.exe -delstore Root ${ca.sha1}\` from an elevated prompt.`,
            ]
          : [];
      return [...linux, ...windows];
    }
    default: {
      const exhaustive: never = platform;
      return exhaustive;
    }
  }
};

const manualDetail = Effect.fnUntraced(function* (host: Host, caroot: string, pem: string) {
  const finish = `Then delete ${caroot}, which holds the CA's private key, unless another tool uses it.`;
  let ca: LocalCaIdentity;
  try {
    ca = localCaIdentity(pem);
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    return `${posix.join(caroot, ROOT_FILE)} is not a readable certificate, so Lando cannot name its trust entries. Remove it from your trust stores with your OS tools. ${finish}`;
  }
  // Directory scan covers missing/malformed profiles.ini and legacy paths; discoverNssDatabases adds nested/absolute profiles.
  const [scanned, written] = yield* Effect.promise(() =>
    Promise.all([
      nssDatabases(host),
      discoverNssDatabases(host.access.env, host.platform === "wsl" ? "linux" : host.platform),
    ]),
  );
  const dirs = yield* Effect.promise(() => dedupeNssDirs([...scanned, ...written.map(({ dir }) => dir)]));
  const nss = dirs.map((dir) => run(nssRemoval(dir, ca.nickname)));
  const brew = (yield* Effect.promise(() => locateBundles(host.access.env, host.platform))).map(
    ({ prefix }) => run(`${quote(posix.join(prefix, "bin", "brew"))} postinstall ca-certificates`),
  );
  const java = javaKeystoreCommand(host.platform, host.access, ca.nickname);
  return [
    `Lando leaves this local CA (SHA-256 ${ca.sha256}) trusted because every Lando installation on this machine and mkcert itself share it.`,
    "After uninstalling every Lando installation, remove it from the trust stores Lando knows about with your OS tools:",
    ...systemStoreCommands(host, caroot, ca),
    ...nss,
    ...(java === undefined ? [] : [run(java)]),
    ...(brew.length === 0 ? [] : ["Once the system store no longer trusts it:", ...brew]),
    finish,
  ].join(" ");
});

const step = (fields: Pick<HostUninstallStep, "target" | "status" | "detail">): HostUninstallStep => ({
  id: LOCAL_CA_TRUST_STEP_ID,
  label: "local CA trust",
  destructive: false,
  ...fields,
});

const planTrustStep = Effect.fnUntraced(function* (host: Host) {
  const { platform, access } = host;
  const caroot = mkcertCaRoot(platform, access.env);
  if (caroot === undefined) {
    return step({ target: "mkcert CAROOT", status: "skipped", detail: "mkcert has no CA directory here." });
  }
  const rootPath = join(caroot, ROOT_FILE);
  let pem: string | undefined;
  try {
    pem = access.readText(rootPath);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return step({
      target: caroot,
      status: "manual",
      detail: `Lando could not read ${rootPath} (${reason}). Remove the local CA from your trust stores with your OS tools, then delete ${caroot} unless another tool uses it.`,
    });
  }
  if (pem === undefined) {
    return step({ target: caroot, status: "skipped", detail: `No local CA in ${caroot}.` });
  }
  const detail = yield* manualDetail(host, caroot, pem);
  return step({ target: caroot, status: "manual", detail });
});

/** Where setup put the trusted copy: the Linux anchor or the staged macOS copy. */
const recordedAnchor = (receipt: HostChangeReceipt): string | undefined =>
  receipt.facts?.anchor ?? receipt.facts?.staged;

const commandsText = (steps: ReadonlyArray<HostChangeStep>): string =>
  steps.map(({ argv }) => `\`sudo ${argv.map(quote).join(" ")}\``).join(", then ");

type AnchorProof =
  | { readonly kind: "matches" }
  | { readonly kind: "gone"; readonly detail: string }
  | { readonly kind: "differs"; readonly detail: string };

const proveAnchor = (access: LocalCaHostAccess, receipt: HostChangeReceipt): AnchorProof => {
  const anchor = recordedAnchor(receipt);
  const digest = receipt.facts?.sha256;
  if (anchor === undefined || digest === undefined) {
    return { kind: "differs", detail: "Lando's record does not name the anchor file and its digest." };
  }
  const text = access.readText(anchor);
  if (text === undefined) return { kind: "gone", detail: `${anchor} is already gone.` };
  return createHash("sha256").update(text).digest("hex") === digest
    ? { kind: "matches" }
    : {
        kind: "differs",
        detail: `${anchor} is not the certificate Lando's setup wrote, so Lando leaves it alone.`,
      };
};

/** The system-store entry setup recorded, undone only while it is still exactly what setup wrote. */
const planAnchorStep = (access: LocalCaHostAccess, receipt: HostChangeReceipt): HostUninstallStep => {
  const base = {
    id: LOCAL_CA_ANCHOR_STEP_ID,
    label: "local CA in the system trust store",
    target: recordedAnchor(receipt) ?? receipt.summary,
    destructive: true,
    receiptId: receipt.id,
    // The apps --keep-data leaves in place still serve HTTPS that this anchor makes trusted.
    preserveOnKeepData: true,
  };
  const change = receiptUndoChange(receipt, "ca");
  if (change === undefined) {
    const detail = receipt.undo._tag === "steps" ? receipt.undo.summary : receipt.undo.detail;
    return { ...base, status: "manual", detail };
  }
  const proof = proveAnchor(access, receipt);
  switch (proof.kind) {
    case "gone":
      return { ...base, status: "skipped", detail: proof.detail };
    case "differs":
      return {
        ...base,
        status: "manual",
        detail: `${proof.detail} If you want it gone, run ${commandsText(change.steps)}.`,
      };
    case "matches":
      return {
        ...base,
        status: "owned",
        detail: `${change.summary}. Every Lando installation on this machine shares this CA, so each other one needs \`lando setup\` again afterwards.`,
        change,
      };
  }
};

const runAnchorUndo = Effect.fnUntraced(function* (
  access: LocalCaHostAccess,
  receipt: HostChangeReceipt,
  step: HostUninstallStep,
  run: HostChangeStepRunner | undefined,
): Effect.fn.Return<HostUninstallOutcome> {
  if (step.change === undefined) return { outcome: "manual", detail: step.detail };
  const proof = yield* Effect.sync(() => proveAnchor(access, receipt));
  if (proof.kind === "gone") return { outcome: "skipped", detail: proof.detail };
  if (proof.kind === "differs") return { outcome: "manual", detail: proof.detail };
  if (run === undefined) {
    return {
      outcome: "manual",
      detail: `Lando has no administrator session; run ${commandsText(step.change.steps)}.`,
    };
  }
  for (const declared of step.change.steps) {
    const ran = yield* Effect.result(run.run(declared.id));
    if (ran._tag === "Failure")
      return { outcome: "failed", error: `${ran.failure.message} ${ran.failure.remediation}` };
    if (ran.success.exitCode !== 0) {
      return {
        outcome: "failed",
        error: `\`${declared.argv.join(" ")}\` exited ${ran.success.exitCode}: ${ran.success.stderr.trim()}`,
      };
    }
  }
  return { outcome: "completed", detail: step.change.summary };
});

const listDirs = (path: string): ReadonlyArray<string> => {
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch (cause) {
    if (cause instanceof Error) return [];
    throw cause;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

export const makeLocalCaHostMaintainer = (
  access: Partial<LocalCaHostAccess> = {},
): HostMaintenanceContribution => {
  const host: LocalCaHostAccess = {
    env: access.env ?? process.env,
    exists: access.exists ?? existsSync,
    readText: access.readText ?? readText,
    listDirs: access.listDirs ?? listDirs,
  };
  return {
    id: LOCAL_CA_MAINTAINER_ID,
    uninstall: {
      protectedPaths: ({ platform }) => protectedMkcertPaths(platform, host.env),
      plan: ({ platform, receipts }) =>
        Effect.map(planTrustStep({ platform, access: host }), (planned) => {
          const receipt = receipts.find(({ id }) => id === TRUST_SYSTEM_STORE_ID);
          return receipt === undefined ? [planned] : [planAnchorStep(host, receipt), planned];
        }),
      // The CA-wide trust step is always manual or skipped; only the recorded anchor runs.
      execute: ({ step: planned, receipts, run }) => {
        const receipt = receipts.find(({ id }) => id === planned.receiptId);
        if (planned.id === LOCAL_CA_ANCHOR_STEP_ID && receipt !== undefined) {
          return runAnchorUndo(host, receipt, planned, run);
        }
        return Effect.succeed(
          planned.status === "skipped"
            ? { outcome: "skipped", detail: planned.detail }
            : { outcome: "manual", detail: planned.detail },
        );
      },
    },
  };
};
