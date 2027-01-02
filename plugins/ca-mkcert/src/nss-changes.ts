import { mapFailures } from "@lando/sdk/command-result";
import type { CaError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { TrustStoreChange } from "@lando/sdk/schema";
import type { StateWrite } from "@lando/sdk/services";
import { Clock, Effect } from "effect";
import {
  type BrowserTrustRecord,
  browserTrustKey,
  openBrowserTrust,
  recordBrowserTrustAddition,
  sameBrowserTrustKey,
} from "./browser-trust-record.ts";
import { parseCertificate } from "./host-trust.ts";
import { caError } from "./mkcert-command.ts";
import { type NssStore, inspectNssStore } from "./nss-store.ts";
import type { NssInspection } from "./nss-trust.ts";

export type NssImport = {
  readonly caroot: string;
  readonly root: string;
  readonly deadlineMs?: number;
};
export type NssTarget = {
  readonly entry: NssInspection;
  readonly store: Exclude<NssStore, { kind: "unreadable" }>;
  readonly mode: "setup" | "refresh";
  readonly matches: (cert9: string) => boolean;
  readonly timeoutMs: number;
};

const REFRESH_COMMAND_MS = 1_500;
const SETUP_COMMAND_MS = 5_000;
const REFRESH_MINIMUM_MS = 500;
// StateBucket's default advisory acquisition can wait two seconds.
const REFRESH_LOCK_MS = 2_000;
export const browserTrustClock = Clock.monotonicTimeNanos.pipe(
  Effect.map((nanoseconds) => Number(nanoseconds / 1_000_000n)),
);

interface NssChangesOptions {
  readonly stateStore: PluginStateStore;
  readonly findCertutil: () => string | null;
  readonly setupToolRemediation: Effect.Effect<string>;
  readonly installInto: (binary: string, input: NssImport, target: NssTarget) => Effect.Effect<NssInspection>;
}

const keep = (result: NssInspection): StateWrite<BrowserTrustRecord, NssInspection> => ({
  _tag: "Keep",
  result,
});
const changeRow = ({ status, changed }: NssInspection): TrustStoreChange => ({ ...status, changed });
const stateFailure = (cause: CaError["cause"]): CaError =>
  caError("Unable to read or save the browser CA trust record.", { cause });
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
    if (entry.action === "leave" || (mode === "refresh" && entry.action !== "add")) return entry;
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
    const bucket = yield* openBrowserTrust(stateStore).pipe(mapFailures(stateFailure));
    if (mode === "refresh") {
      const store = inspectNssStore(database, input.root);
      if (store.kind !== "absent") return entry;
      const key = browserTrustKey(database, store.files.cert9, sha);
      if (key === undefined) return entry;
      const current = yield* bucket.get.pipe(mapFailures(stateFailure));
      if (current?.additions.some((row) => sameBrowserTrustKey(row, key))) return entry;
    }
    if (binary === null) return failed(entry, "certutil-missing", "NSS's certutil is not installed.");
    const outOfTime = () =>
      failed(entry, "refresh-time-limit", "There was not enough time to update this database safely.");
    const deadline = input.deadlineMs;
    if (
      deadline !== undefined &&
      deadline - (yield* browserTrustClock) < REFRESH_LOCK_MS + REFRESH_MINIMUM_MS
    ) {
      return outOfTime();
    }
    const transaction = (checkpoint: Effect.Effect<void>) =>
      bucket
        .mutate((current) =>
          Effect.gen(function* () {
            yield* checkpoint;
            const store = inspectNssStore(database, input.root);
            if (store.kind === "unreadable" || (mode === "refresh" && store.kind !== "absent")) {
              return keep(entry);
            }
            const key = browserTrustKey(database, store.files.cert9, sha);
            if (key === undefined) return keep(entry);
            if (mode === "refresh" && current?.additions.some((row) => sameBrowserTrustKey(row, key))) {
              return keep(entry);
            }
            const matches = (cert9: string) => {
              const fresh = browserTrustKey(database, cert9, sha);
              return fresh !== undefined && sameBrowserTrustKey(key, fresh);
            };
            // Reserve time for a second command to remove a partial import and for the receipt.
            const remaining = deadline === undefined ? undefined : deadline - (yield* browserTrustClock);
            if (remaining !== undefined && remaining <= REFRESH_MINIMUM_MS) return keep(outOfTime());
            const result = yield* installInto(binary, input, {
              entry,
              store,
              mode,
              matches,
              timeoutMs:
                remaining === undefined
                  ? SETUP_COMMAND_MS
                  : Math.min(
                      REFRESH_COMMAND_MS,
                      Math.max(1, Math.floor((remaining - REFRESH_MINIMUM_MS) / 2)),
                    ),
            });
            if (!result.changed) {
              return keep(
                mode === "refresh" && result.status.reason === "missing"
                  ? failed(result, "install-failed", "The database still does not include the local CA.")
                  : result,
              );
            }
            if (store.kind !== "absent") return keep(result);
            if (!matches(store.files.cert9)) {
              return keep(failed(result, "database-replaced", "The browser database moved or was replaced."));
            }
            const value = yield* recordBrowserTrustAddition(current, key);
            return value === undefined ? keep(result) : ({ _tag: "Set", value, result } as const);
          }),
        )
        .pipe(mapFailures(stateFailure));
    // Once a bounded browser write starts, an interrupt must wait for verification and recording.
    // Otherwise an import could succeed just before the parent times out and never be recorded.
    return yield* Effect.uninterruptibleMask((restore) => transaction(restore(Effect.yieldNow)));
  });

  const run = (mode: "setup" | "refresh", input: NssImport, rows: readonly NssInspection[]) =>
    Effect.forEach(rows, (row) =>
      change(mode, input, row).pipe(
        Effect.catch((error) => Effect.succeed(failed(row, "trust-record-failed", error.message))),
      ),
    );

  return {
    install: (input: NssImport, rows: readonly NssInspection[]) => run("setup", input, rows),
    refresh: (input: NssImport, rows: readonly NssInspection[]) =>
      run(
        "refresh",
        input,
        rows.filter(({ action }) => action === "add"),
      ).pipe(
        Effect.map((rows) =>
          rows.filter(({ changed, status }) => changed || status.reason !== "missing").map(changeRow),
        ),
      ),
  };
};
