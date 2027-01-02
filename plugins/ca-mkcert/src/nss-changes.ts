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
  readonly matches: (cert9: string) => boolean;
  readonly timeoutMs: number;
};

// A single certutil attempt must not consume the whole start budget.
const REFRESH_COMMAND_MS = 1_500;
// Setup can give NSS longer but still has to settle before releasing the lock.
const SETUP_COMMAND_MS = 5_000;
// Leave time for the native verification and receipt write after certutil.
const REFRESH_FINISH_MS = 500;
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
    const locate = () => {
      const store = inspectNssStore(database, input.root);
      if (store.kind === "unreadable" || (mode === "refresh" && store.kind !== "absent")) return undefined;
      const key = browserTrustKey(database, store.files.cert9, sha);
      return key === undefined ? undefined : { store, key };
    };
    const recorded = (
      current: BrowserTrustRecord | null,
      key: NonNullable<ReturnType<typeof browserTrustKey>>,
    ) => current?.additions.some((row) => sameBrowserTrustKey(row, key)) ?? false;
    const recordFailure = () =>
      failed(entry, "trust-record-failed", "Lando could not read its record of browser certificate changes.");
    if (binary === null) {
      const target = locate();
      if (target === undefined) return entry;
      return yield* openBrowserTrust(stateStore).pipe(
        Effect.flatMap((bucket) => bucket.get),
        Effect.map((current) =>
          recorded(current, target.key)
            ? entry
            : failed(entry, "certutil-missing", "NSS's certutil is not installed."),
        ),
        Effect.catch(() => Effect.succeed(recordFailure())),
      );
    }
    const outOfTime = () =>
      failed(entry, "refresh-time-limit", "There was not enough time to update this database safely.");
    const deadline = input.deadlineMs;
    if (
      deadline !== undefined &&
      deadline - (yield* browserTrustClock) < REFRESH_LOCK_MS + REFRESH_FINISH_MS
    ) {
      return outOfTime();
    }
    const install = Effect.fnUntraced(function* (current: BrowserTrustRecord | null) {
      const target = locate();
      if (target === undefined || (mode === "refresh" && recorded(current, target.key))) {
        return { result: entry };
      }
      const { key, store } = target;
      const matches = (cert9: string) => {
        const fresh = browserTrustKey(database, cert9, sha);
        return fresh !== undefined && sameBrowserTrustKey(key, fresh);
      };
      // Split the remaining process budget between import and possible partial-import cleanup.
      const remaining = deadline === undefined ? undefined : deadline - (yield* browserTrustClock);
      if (remaining !== undefined && remaining < REFRESH_FINISH_MS + 2) return { result: outOfTime() };
      const result = yield* installInto(binary, input, {
        entry,
        store,
        matches,
        timeoutMs:
          remaining === undefined
            ? SETUP_COMMAND_MS
            : Math.min(REFRESH_COMMAND_MS, Math.floor((remaining - REFRESH_FINISH_MS) / 2)),
      });
      if (!result.changed) {
        return {
          result:
            mode === "refresh" && result.status.reason === "missing"
              ? failed(result, "install-failed", "The database still does not include the local CA.")
              : result,
        };
      }
      if (store.kind !== "absent") return { result };
      if (!matches(store.files.cert9)) {
        return { result: failed(result, "database-replaced", "The browser database moved or was replaced.") };
      }
      return { result, addition: key };
    });
    // Once a bounded browser write starts, an interrupt must wait for verification and recording.
    // Otherwise an import could succeed just before the parent times out and never be recorded.
    const completed = yield* Ref.make<NssInspection | undefined>(undefined);
    return yield* Effect.uninterruptibleMask((restore) =>
      restore(openBrowserTrust(stateStore)).pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate((current) =>
            Effect.gen(function* () {
              yield* restore(Effect.yieldNow);
              const { result, addition } = yield* install(current);
              yield* Ref.set(completed, result);
              if (addition === undefined) return keep(result);
              const value = yield* recordBrowserTrustAddition(current, addition);
              return value === undefined ? keep(result) : ({ _tag: "Set", value, result } as const);
            }),
          ),
        ),
        Effect.catch(() =>
          Effect.gen(function* () {
            const result = yield* Ref.get(completed);
            if (result !== undefined) return result;
            if (mode === "refresh") return recordFailure();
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
          rows.filter(({ changed, status }) => changed || status.reason !== "missing").map(changeRow),
        ),
      ),
  };
};
