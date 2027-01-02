/**
 * The uninstall step for the mkcert local CA. Every Lando data root on a host shares one mkcert
 * `CAROOT`, and so does mkcert itself, so Lando cannot prove the CA is its own and never removes it.
 * The step names the exact trust entries mkcert v1.4.4 and Lando's setup created for this CA (mkcert's
 * serial-named anchor and Lando's fixed `lando-local-ca` one) in the stores Lando knows about, and the OS commands that remove them; none of them needs Lando's mkcert binary, which
 * purge deletes. Planning only reads
 * files: the uninstall contract offers no subprocesses.
 *
 * Uninstall offers to undo the trust Lando can prove it added: the setup-recorded system-store
 * anchor and this CA's entries in recorded browser databases. `--keep-data` leaves both.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import type { HostMaintenanceContribution, HostUninstallInput } from "@lando/sdk/plugins";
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
import { parseCertificate } from "./host-trust.ts";
import { mkcertNickname } from "./nss-trust.ts";
import {
  LANDO_ANCHOR_NAME,
  LINUX_ANCHOR_STORES,
  MACOS_STAGED_ROOT,
  MACOS_SYSTEM_KEYCHAIN,
} from "./system-trust.ts";
import { quote, runCommand as run } from "./uninstall-command.ts";
import { javaKeystoreCommand } from "./uninstall-java.ts";
import { BROWSER_UNDO_STEP, planNssRemoval, runBrowserUndo } from "./uninstall-nss.ts";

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
}

interface LocalCaIdentity {
  readonly nickname: string;
  readonly sha1: string;
  readonly sha256: string;
}

/** The host the plan describes. */
interface Host {
  readonly platform: HostPlatform;
  readonly access: LocalCaHostAccess;
}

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

const planTrustSteps = Effect.fnUntraced(function* (input: HostUninstallInput, access: LocalCaHostAccess) {
  const { platform } = input;
  const caroot = mkcertCaRoot(platform, access.env);
  const rootPath = caroot === undefined ? undefined : join(caroot, ROOT_FILE);
  const read = yield* Effect.result(
    Effect.try({
      try: () => (rootPath === undefined ? undefined : access.readText(rootPath)),
      catch: causeMessage,
    }),
  );
  const pem = read._tag === "Success" ? read.success : undefined;
  const certificate = pem === undefined ? undefined : parseCertificate(pem);
  const { manual, browserStep } = yield* planNssRemoval(
    input,
    access,
    certificate === undefined ? undefined : pem,
  );
  if (caroot === undefined) {
    return [
      browserStep,
      step({ target: "mkcert CAROOT", status: "skipped", detail: "mkcert has no CA directory here." }),
    ];
  }
  if (read._tag === "Failure") {
    return [
      browserStep,
      step({
        target: caroot,
        status: "manual",
        detail: `Lando could not read ${rootPath} (${read.failure}). Remove the local CA from your trust stores with your OS tools, then delete ${caroot} unless another tool uses it.`,
      }),
    ];
  }
  if (pem === undefined) {
    return [browserStep, step({ target: caroot, status: "skipped", detail: `No local CA in ${caroot}.` })];
  }
  const finish = `Then delete ${caroot}, which holds the CA's private key, unless another tool uses it.`;
  if (certificate === undefined) {
    return [
      browserStep,
      step({
        target: caroot,
        status: "manual",
        detail: `${posix.join(caroot, ROOT_FILE)} is not a readable certificate, so Lando cannot name its trust entries. Remove it from your trust stores with your OS tools. ${finish}`,
      }),
    ];
  }
  const ca = {
    nickname: mkcertNickname(pem),
    sha1: certificate.fingerprint.replaceAll(":", ""),
    sha256: certificate.fingerprint256,
  };
  const brew = (yield* Effect.promise(() => locateBundles(access.env, platform))).map(({ prefix }) =>
    run(`${quote(posix.join(prefix, "bin", "brew"))} postinstall ca-certificates`),
  );
  const java = javaKeystoreCommand(platform, access, ca.nickname);
  const detail = [
    `Lando keeps the local CA files (SHA-256 ${ca.sha256}) and any trust not selected for removal because other Lando installations and mkcert may use them.`,
    "After uninstalling every Lando installation, remove it from the trust stores Lando knows about with your OS tools:",
    ...systemStoreCommands({ platform, access }, caroot, ca),
    ...manual,
    ...(java === undefined ? [] : [run(java)]),
    ...(brew.length === 0 ? [] : ["Once the system store no longer trusts it:", ...brew]),
    finish,
  ].join(" ");
  return [browserStep, step({ target: caroot, status: "manual", detail })];
});

const step = (fields: Pick<HostUninstallStep, "target" | "status" | "detail">): HostUninstallStep => ({
  id: LOCAL_CA_TRUST_STEP_ID,
  label: "local CA trust",
  destructive: false,
  ...fields,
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
  };
  return {
    id: LOCAL_CA_MAINTAINER_ID,
    uninstall: {
      undoSteps: [BROWSER_UNDO_STEP],
      protectedPaths: ({ platform }) => protectedMkcertPaths(platform, host.env),
      plan: (input) =>
        Effect.map(planTrustSteps(input, host), (planned) => {
          const receipt = input.receipts.find(({ id }) => id === TRUST_SYSTEM_STORE_ID);
          return receipt === undefined ? planned : [planAnchorStep(host, receipt), ...planned];
        }),
      execute: (input) => {
        const { step: planned, run } = input;
        if (planned.id === BROWSER_UNDO_STEP) {
          return runBrowserUndo(input, host);
        }
        const receipt = input.receipts.find(({ id }) => id === planned.receiptId);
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
