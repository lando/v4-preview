import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { TrustStoreStatus } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { type Context, Effect, type Scope } from "effect";

import type { HostEnv } from "./homebrew-trust.ts";
import { parseCertificate } from "./host-trust.ts";
import { failureDetail } from "./mkcert-command.ts";
import { type NssImport, type NssTarget, makeNssChanges } from "./nss-changes.ts";
import { type NssDatabase, inventoryNssDatabases } from "./nss-databases.ts";
import {
  type NssStore,
  type ReadableNssStore,
  inspectNssStore,
  nssDisplayText,
  usableNssLabel,
} from "./nss-store.ts";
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

export interface NssInstallResult extends NssInspection {
  readonly addition?: { readonly store: ReadableNssStore; readonly ownsNickname: boolean };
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
  readonly stateStore: PluginStateStore;
  readonly env: HostEnv;
  readonly platform: string;
  readonly exists?: ((path: string) => boolean) | undefined;
}

export const makeNssTrust = ({
  processRunner,
  stateStore,
  env,
  platform,
  exists = existsSync,
}: NssTrustOptions) => {
  const located = Effect.promise(async () =>
    (await inventoryNssDatabases(env, platform)).filter(({ inUse }) => inUse),
  );
  const findCertutil = () => Bun.which("certutil", { PATH: env.PATH ?? "" });

  const prepareWrite = makeNssWriter(processRunner);

  const prepareInstall = Effect.fnUntraced(function* (
    binary: string,
    input: NssImport,
    { entry: { database }, store: before, matches, timeoutMs }: NssTarget,
  ): Effect.fn.Return<Effect.Effect<NssInstallResult>, never, Scope.Scope> {
    const { action, status } = verdict(database, before);
    const unchanged = { database, action, status, changed: false };
    if (action === "leave") return Effect.succeed(unchanged);
    const nickname = mkcertNickname(input.root);
    const request = { kind: "add", nickname, root: input.root, timeoutMs } as const;
    const add = yield* prepareWrite(binary, before.files, request);
    return Effect.gen(function* () {
      const added = yield* add;
      const after = inspectNssStore(database, input.root);
      const inspected = verdict(database, after);
      if (after.kind !== "unreadable" && !matches(after)) {
        return {
          ...unchanged,
          status: {
            ...status,
            state: "unknown",
            reason: "database-replaced",
            detail: "The browser database moved or was replaced.",
            remediation: "Run `lando setup` to review and install browser trust.",
          },
        } satisfies NssInstallResult;
      }
      const ownsNickname = after.kind === "present" && after.label === nickname && usableNssLabel(after);
      const addition =
        before.kind === "absent" && after.kind === "present" && inspected.status.state === "trusted"
          ? { store: after, ownsNickname }
          : undefined;
      if (added.exitCode !== 0 && addition === undefined) {
        let detail = failureDetail(added);
        const lockedToken =
          detail.includes("SEC_ERROR_TOKEN_NOT_LOGGED_IN") || detail.includes("SEC_ERROR_BAD_PASSWORD");
        if (lockedToken)
          detail = "A primary password protects this certificate store, so Lando could not update it.";
        if (
          before.kind === "absent" &&
          after.kind === "present" &&
          ownsNickname &&
          after.legacy === "missing" &&
          after.modern === "missing"
        ) {
          // certutil can insert the certificate before it discovers that it cannot set trust.
          const removed = yield* Effect.scoped(
            Effect.flatten(prepareWrite(binary, after.files, { kind: "delete", nickname, timeoutMs })),
          );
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
              ? `In ${database.browser}'s certificate settings, unlock the certificate store, import ${join(input.caroot, "rootCA.pem")}, and trust it to identify websites.`
              : `Close ${database.browser} if it reports the database is locked, then run \`lando setup\` again.`,
          },
        } satisfies NssInstallResult;
      }
      const changed = inspected.status.state === "trusted" && (before.kind === "present" || ownsNickname);
      const result = { ...inspected, database, changed, ...(addition === undefined ? {} : { addition }) };
      const detail = `Restart ${database.browser} to use it.`;
      return changed ? { ...result, status: { ...result.status, detail } } : result;
    });
  });

  const changes = makeNssChanges({
    stateStore,
    findCertutil,
    setupToolRemediation: Effect.map(nssInstallLimit(exists), (limit) =>
      toolMissingRemediation(env.PATH ?? "", limit),
    ),
    prepareInstall,
  });
  const inspect = Effect.fn("Nss.inspect")(function* (root: string) {
    return (yield* located).map((database) => inspectDatabase(database, root));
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
    inspect,
    install: (caroot: string, root: string, rows: ReadonlyArray<NssInspection>) =>
      changes.install({ caroot, root }, rows),
    refresh: Effect.fn("Nss.refresh")(function* (input: NssImport) {
      const rows = yield* Effect.forEach(yield* located, (database) =>
        Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => inspectDatabase(database, input.root)))),
      );
      return yield* changes.refresh(input, rows);
    }),
  };
};
