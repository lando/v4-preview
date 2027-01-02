import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TrustStoreStatus } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

import type { HostEnv } from "./homebrew-trust.ts";
import { parseCertificate } from "./host-trust.ts";
import { failureDetail } from "./mkcert-command.ts";
import { type NssDatabase, inventoryNssDatabases } from "./nss-databases.ts";
import { type NssStore, inspectNssStore, nssDisplayText, usableNssLabel } from "./nss-store.ts";
import {
  installNssCertutil,
  nssInstallLimit,
  nssPackage,
  toolMissingRemediation,
} from "./nss-tool-change.ts";
import { makeNssWriter } from "./nss-writer.ts";
import { INSTALL_TRUST_REMEDIATION } from "./system-trust.ts";

/** The nickname `mkcert -install` gives the root: its serial number in decimal. */
const mkcertNickname = (root: string): string => {
  const serial = parseCertificate(root)?.serialNumber;
  return serial === undefined ? "mkcert development CA" : `mkcert development CA ${BigInt(`0x${serial}`)}`;
};

type NssVerdict = { readonly action: "add" | "repair" | "leave"; readonly status: TrustStoreStatus };

export interface NssInspection extends NssVerdict {
  readonly database: NssDatabase;
  readonly changed: boolean;
}

const verdict = (database: NssDatabase, store: NssStore): NssVerdict => {
  const status = (state: Omit<TrustStoreStatus, "id" | "name" | "location">): TrustStoreStatus => ({
    id: "nss",
    name: database.name,
    location: database.dir,
    ...state,
  });
  switch (store.kind) {
    case "unreadable":
      return {
        action: "leave",
        status: status({
          state: "unknown",
          reason: "inspection-failed",
          detail: `Lando could not read the database: ${nssDisplayText(store.reason)}`,
          remediation: `Close ${database.browser} if the database is locked, then run \`lando doctor\`.`,
        }),
      };
    case "absent":
      return {
        action: "add",
        status: status({
          state: "untrusted",
          reason: "missing",
          detail: "The database does not include the local CA.",
          remediation: INSTALL_TRUST_REMEDIATION,
        }),
      };
    case "present": {
      const { legacy, modern } = store;
      if (legacy === "trusted" && (modern === "missing" || modern === "trusted")) {
        return { action: "leave", status: status({ state: "trusted" }) };
      }
      if (
        (legacy === "missing" || legacy === "none" || legacy === "unsigned-trust") &&
        modern === "trusted"
      ) {
        return {
          action: "repair",
          status: status({
            state: "unknown",
            reason: "older-browsers",
            detail:
              "Newer browsers trust the local CA here, but browsers with NSS older than 3.114 lack a compatible trust entry. Lando cannot tell which NSS version the browser uses.",
            remediation: "Run `lando setup` to add trust for older browsers.",
          }),
        };
      }
      if (legacy === "unsigned-trust" && modern === "missing") {
        return {
          action: "repair",
          status: status({
            state: "untrusted",
            reason: "missing-trust-signature",
            detail: "The database holds the local CA, but the signature on its trust record is missing.",
            remediation: "Run `lando setup` to repair browser trust.",
          }),
        };
      }
      return {
        action: "leave",
        status: status({
          state: "untrusted",
          reason: "not-trusted-for-tls",
          detail: "The database holds the local CA but does not consistently trust it to identify websites.",
          remediation: `In ${database.browser}'s certificate settings, trust the local CA to identify websites, then run \`lando doctor\`.`,
        }),
      };
    }
    default: {
      const exhaustive: never = store;
      return exhaustive;
    }
  }
};

const inspectDatabase = (database: NssDatabase, root: string): NssInspection => ({
  database,
  ...verdict(database, inspectNssStore(database, root)),
  changed: false,
});

export interface NssTrustOptions {
  readonly processRunner: Context.Service.Shape<typeof ProcessRunner>;
  readonly env: HostEnv;
  readonly platform: string;
  readonly exists?: ((path: string) => boolean) | undefined;
}

export const makeNssTrust = ({ processRunner, env, platform, exists = existsSync }: NssTrustOptions) => {
  const located = Effect.promise(async () =>
    (await inventoryNssDatabases(env, platform)).filter(({ inUse }) => inUse),
  );
  const findCertutil = () => Bun.which("certutil", { PATH: env.PATH ?? "" });

  const write = makeNssWriter(processRunner);

  const installInto = Effect.fnUntraced(function* (
    binary: string,
    input: { readonly caroot: string; readonly root: string },
    database: NssDatabase,
  ) {
    const before = inspectNssStore(database, input.root);
    const { action, status } = verdict(database, before);
    const unchanged = { database, action, status, changed: false };
    if (action === "leave" || before.kind === "unreadable") return unchanged;
    const path = join(input.caroot, "rootCA.pem");
    const nickname = mkcertNickname(input.root);
    const added = yield* write(binary, before.files, ["-A", "-t", "C,,", "-n", nickname, "-i", path]);
    const after = inspectNssStore(database, input.root);
    if (added.exitCode !== 0) {
      let detail = failureDetail(added);
      const lockedToken =
        detail.includes("SEC_ERROR_TOKEN_NOT_LOGGED_IN") || detail.includes("SEC_ERROR_BAD_PASSWORD");
      if (lockedToken)
        detail = "A primary password protects this certificate store, so Lando could not update it.";
      if (
        before.kind === "absent" &&
        after.kind === "present" &&
        after.label === nickname &&
        usableNssLabel(after) &&
        after.legacy === "missing" &&
        after.modern === "missing"
      ) {
        // certutil can insert the certificate before it discovers that it cannot set trust.
        const removed = yield* write(binary, after.files, ["-D", "-n", after.label]);
        if (removed.exitCode !== 0)
          detail += ` Could not remove the incomplete import: ${failureDetail(removed)}`;
      } else if (before.kind === "absent" && after.kind === "unreadable") {
        detail += ` Could not check for an incomplete import: ${nssDisplayText(after.reason)}`;
      }
      return {
        ...unchanged,
        status: {
          ...status,
          state: "untrusted",
          reason: "install-failed",
          detail,
          remediation: lockedToken
            ? `In ${database.browser}'s certificate settings, unlock the certificate store, import ${path}, and trust it to identify websites.`
            : `Close ${database.browser} if it reports the database is locked, then run \`lando setup\` again.`,
        },
      } satisfies NssInspection;
    }
    const inspected = verdict(database, after);
    return inspected.status.state === "trusted"
      ? {
          ...inspected,
          database,
          changed: true,
          status: { ...inspected.status, detail: `Restart ${database.browser} to use it.` },
        }
      : { ...inspected, database, changed: false };
  });

  return {
    planToolInstall: Effect.fn("Nss.planToolInstall")(function* <E>(
      readRoot: Effect.Effect<string | undefined, E>,
    ) {
      if (findCertutil() !== null) return [];
      const databases = yield* located;
      if (databases.length === 0) return [];
      const read = yield* Effect.result(readRoot);
      if (read._tag === "Failure") return [];
      const root = read.success;
      if (root !== undefined && databases.every((db) => inspectDatabase(db, root).action === "leave"))
        return [];
      if ((yield* nssInstallLimit(exists)) !== undefined) return [];
      const candidate = nssPackage(exists);
      return candidate === undefined ? [] : [installNssCertutil(candidate, findCertutil)];
    }),
    inspect: Effect.fn("Nss.inspect")(function* (root: string) {
      return (yield* located).map((database) => inspectDatabase(database, root));
    }),
    install: Effect.fn("Nss.install")(function* (
      caroot: string,
      root: string,
      inspections: ReadonlyArray<NssInspection>,
    ) {
      const binary = findCertutil();
      if (binary === null && inspections.some(({ action }) => action !== "leave")) {
        const remediation = toolMissingRemediation(env.PATH ?? "", yield* nssInstallLimit(exists));
        return inspections.map((entry) =>
          entry.action === "leave"
            ? entry
            : {
                ...entry,
                status: {
                  ...entry.status,
                  detail: `${entry.status.detail} NSS's certutil is not installed, so setup could not update this database.`,
                  remediation,
                },
              },
        );
      }
      return yield* Effect.forEach(inspections, (entry) =>
        binary !== null && entry.action !== "leave"
          ? installInto(binary, { caroot, root }, entry.database)
          : Effect.succeed(entry),
      );
    }),
  };
};
