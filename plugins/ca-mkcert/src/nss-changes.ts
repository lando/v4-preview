import type { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { TrustStoreChange } from "@lando/sdk/schema";
import type { StateWrite } from "@lando/sdk/services";
import { Clock, Effect, Ref } from "effect";
import {
  type BrowserTrustRecord,
  browserTrustKey,
  openBrowserTrust,
  recordBrowserTrustAddition,
  sameBrowserTrustKey,
} from "./browser-trust-record.ts";
import { parseCertificate } from "./host-trust.ts";
import { type ReadableNssStore, inspectNssStore, sameNssStoreIdentity } from "./nss-store.ts";
import type { NssInspection, NssInstallResult } from "./nss-trust.ts";

export type NssImport = {
  readonly caroot: string;
  readonly root: string;
  readonly deadlineMs?: number;
};
export type NssTarget = {
  readonly entry: NssInspection;
  readonly store: ReadableNssStore;
  readonly matches: (store: ReadableNssStore) => boolean;
  readonly timeoutMs: number;
};

const REFRESH_COMMAND_MS = 1_500;
const SETUP_COMMAND_MS = 5_000;
// Leave time in activation for import, possible cleanup, and the receipt.
const REFRESH_START_MS = 5_000;
const browserTrustClock = Clock.monotonicTimeNanos.pipe(Effect.map((ns) => Number(ns / 1_000_000n)));
export const browserTrustDeadline = browserTrustClock.pipe(Effect.map((now) => now + REFRESH_START_MS));

interface NssChangesOptions {
  readonly stateStore: PluginStateStore;
  readonly findCertutil: () => string | null;
  readonly setupToolRemediation: Effect.Effect<string>;
  readonly installInto: (
    binary: string,
    input: NssImport,
    target: NssTarget,
  ) => Effect.Effect<NssInstallResult>;
}

const keep = (result: NssInspection): StateWrite<BrowserTrustRecord, NssInspection> => ({
  _tag: "Keep",
  result,
});
const failed = (entry: NssInspection, reason: string, detail: string): NssInspection => ({
  ...entry,
  action: "leave",
  changed: false,
  status: {
    ...entry.status,
    state: "untrusted",
    reason,
    detail,
    remediation: "Run `lando setup` to review and install browser trust.",
  },
});

export const makeNssChanges = ({
  stateStore,
  findCertutil,
  setupToolRemediation,
  installInto,
}: NssChangesOptions) => {
  const change = Effect.fnUntraced(function* (
    mode: "setup" | "refresh",
    input: NssImport,
    entry: NssInspection,
  ) {
    if (entry.action === "leave") return entry;
    const binary = findCertutil();
    if (binary === null && mode === "setup") {
      return {
        ...entry,
        status: {
          ...entry.status,
          detail: `${entry.status.detail} NSS's certutil is not installed, so setup could not update this database.`,
          remediation: yield* setupToolRemediation,
        },
      };
    }
    const sha = parseCertificate(input.root)?.fingerprint256.replaceAll(":", "").toLowerCase();
    if (sha === undefined) return entry;
    const { database } = entry;
    const locate = () => {
      const store = inspectNssStore(database, input.root);
      if (store.kind === "unreadable" || (mode === "refresh" && store.kind !== "absent")) return undefined;
      return { store, key: browserTrustKey(database, store, sha) };
    };
    const recorded = (current: BrowserTrustRecord | null, key: ReturnType<typeof browserTrustKey>) =>
      current?.additions.some((row) => sameBrowserTrustKey(row, key)) ?? false;
    const recordFailure = (error: StateStoreError) =>
      error.lockFailure === "timeout"
        ? entry
        : failed(
            entry,
            "trust-record-failed",
            "Lando could not read its record of browser certificate changes.",
          );
    if (binary === null) {
      const target = locate();
      if (target === undefined) return entry;
      return yield* openBrowserTrust(stateStore).pipe(
        Effect.flatMap((bucket) => bucket.get),
        Effect.flatMap((current) =>
          recorded(current, target.key)
            ? Effect.succeed(entry)
            : Effect.map(setupToolRemediation, (remediation) => {
                const missingTool = failed(entry, "certutil-missing", "NSS's certutil is not installed.");
                return { ...missingTool, status: { ...missingTool.status, remediation } };
              }),
        ),
        Effect.catch((error) => Effect.succeed(recordFailure(error))),
      );
    }
    const install = Effect.fnUntraced(function* (current: BrowserTrustRecord | null) {
      const target = locate();
      if (target === undefined || (mode === "refresh" && recorded(current, target.key))) {
        return { result: entry };
      }
      if (input.deadlineMs !== undefined && (yield* browserTrustClock) >= input.deadlineMs) {
        return {
          result: failed(
            entry,
            "refresh-time-limit",
            "There was not enough time to update this database safely.",
          ),
        };
      }
      const { store } = target;
      const { addition, ...installed } = yield* installInto(binary, input, {
        entry,
        store,
        matches: (seen) => sameNssStoreIdentity(store, seen),
        timeoutMs: mode === "setup" ? SETUP_COMMAND_MS : REFRESH_COMMAND_MS,
      });
      return {
        result:
          !installed.changed && mode === "refresh" && installed.status.reason === "missing"
            ? failed(installed, "install-failed", "The database still does not include the local CA.")
            : installed,
        addition,
      };
    });
    const completed = yield* Ref.make<NssInspection | undefined>(undefined);
    // The lock wait can finish before honoring an interrupt; the import and receipt must finish together.
    return yield* Effect.uninterruptibleMask((restore) =>
      restore(openBrowserTrust(stateStore)).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate((current) =>
            Effect.gen(function* () {
              yield* restore(Effect.yieldNow);
              const { result, addition } = yield* install(current);
              yield* Ref.set(completed, result);
              if (addition?.ownsNickname !== true) return keep(result);
              const value = yield* recordBrowserTrustAddition(
                current,
                browserTrustKey(database, addition.store, sha),
              );
              return value === undefined ? keep(result) : ({ _tag: "Set", value, result } as const);
            }),
          ),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            const result = yield* Ref.get(completed);
            if (result !== undefined) return result;
            if (mode === "refresh") return recordFailure(error);
            // The explicit setup request authorizes the change even without a receipt.
            yield* restore(Effect.yieldNow);
            return (yield* install(null)).result;
          }),
        ),
      ),
    );
  });

  const run = (mode: "setup" | "refresh", input: NssImport, rows: readonly NssInspection[]) =>
    Effect.forEach(rows, (row) => change(mode, input, row));

  return {
    install: (input: NssImport, rows: readonly NssInspection[]) => run("setup", input, rows),
    refresh: (input: NssImport, rows: readonly NssInspection[]) =>
      run(
        "refresh",
        input,
        rows.filter(({ action }) => action === "add"),
      ).pipe(
        Effect.map((rows) =>
          rows
            .filter(({ changed, status }) => changed || status.reason !== "missing")
            .map(({ status, changed }): TrustStoreChange => ({ ...status, changed })),
        ),
      ),
  };
};
