import type { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { TrustStoreChange } from "@lando/sdk/schema";
import { type StateMutation, browserTrustClockMs } from "@lando/sdk/services";
import { Effect, Ref, Scope } from "effect";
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

// A single certutil attempt must not consume the whole start budget.
const REFRESH_COMMAND_MS = 1_500;
// Setup can give NSS longer but still has to settle before releasing the lock.
const SETUP_COMMAND_MS = 5_000;
// Two 1.5 s commands (import and possible cleanup), watchdog margins, then verification and receipt IO.
const REFRESH_SETTLE_MS = 4_000;

interface NssChangesOptions {
  readonly stateStore: PluginStateStore;
  readonly findCertutil: () => string | null;
  readonly setupToolRemediation: Effect.Effect<string>;
  readonly prepareInstall: (
    binary: string,
    input: NssImport,
    target: NssTarget,
  ) => Effect.Effect<Effect.Effect<NssInstallResult>, never, Scope.Scope>;
}

const keep = (result: NssInspection) =>
  ({
    _tag: "Keep",
    result,
  }) as const;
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
  prepareInstall,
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
    const recorded = (
      current: BrowserTrustRecord | null,
      key: NonNullable<ReturnType<typeof browserTrustKey>>,
    ) => current?.additions.some((row) => sameBrowserTrustKey(row, key)) ?? false;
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
    const outOfTime = () =>
      failed(entry, "refresh-time-limit", "There was not enough time to update this database safely.");
    const scope = yield* Scope.Scope;
    const plan = Effect.fnUntraced(function* (
      current: BrowserTrustRecord | null,
      remember: (result: NssInspection) => Effect.Effect<void>,
    ): Effect.fn.Return<StateMutation<BrowserTrustRecord, NssInspection>> {
      const target = locate();
      if (target === undefined || (mode === "refresh" && recorded(current, target.key))) {
        return keep(entry);
      }
      const { store } = target;
      const run = yield* prepareInstall(binary, input, {
        entry,
        store,
        matches: (seen) => sameNssStoreIdentity(store, seen),
        timeoutMs: mode === "setup" ? SETUP_COMMAND_MS : REFRESH_COMMAND_MS,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      return {
        _tag: "Commit",
        write: Effect.gen(function* () {
          if (
            input.deadlineMs !== undefined &&
            input.deadlineMs - (yield* browserTrustClockMs) < REFRESH_SETTLE_MS
          ) {
            return keep(outOfTime());
          }
          const { addition, ...installed } = yield* run;
          const result =
            !installed.changed && mode === "refresh" && installed.status.reason === "missing"
              ? failed(installed, "install-failed", "The database still does not include the local CA.")
              : installed;
          yield* remember(result);
          if (addition?.ownsNickname !== true) return keep(result);
          const value = yield* recordBrowserTrustAddition(
            current,
            browserTrustKey(database, addition.store, sha),
          );
          return value === undefined ? keep(result) : { _tag: "Set", value, result };
        }),
      };
    });
    const completed = yield* Ref.make<NssInspection | undefined>(undefined);
    return yield* openBrowserTrust(stateStore).pipe(
      Effect.flatMap((bucket) =>
        bucket.mutate((current) => plan(current, (result) => Ref.set(completed, result))),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const result = yield* Ref.get(completed);
          if (result !== undefined) return result;
          if (mode === "refresh") return recordFailure(error);
          // The explicit setup request authorizes the change even without a receipt.
          const action = yield* plan(null, () => Effect.void);
          return action._tag === "Commit"
            ? (yield* Effect.uninterruptible(action.write)).result
            : action.result;
        }),
      ),
    );
  });

  const run = (mode: "setup" | "refresh", input: NssImport, rows: readonly NssInspection[]) =>
    Effect.forEach(rows, (row) => Effect.scoped(change(mode, input, row)));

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
