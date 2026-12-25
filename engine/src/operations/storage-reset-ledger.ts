import {
  annotateFailureContext,
  failureOutcomeFromCause,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { StorageResetResult } from "@lando/sdk/schema";
import { Context, Effect, Exit, Ref } from "effect";
import type { SelectedStore, StorageResetSelection } from "./storage-reset-selection.ts";

interface StorageResetLedger {
  /** Deletes the provider may have committed without answering. */
  readonly attempted: ReadonlyArray<string>;
  readonly deleteRefused: boolean;
  readonly deleted: ReadonlyArray<string>;
  readonly created: ReadonlyArray<string>;
}

export const emptyStorageResetLedger: StorageResetLedger = {
  attempted: [],
  deleteRefused: false,
  deleted: [],
  created: [],
};

const StorageResetLedgerRef = Context.Reference<Ref.Ref<StorageResetLedger> | undefined>(
  "@lando/engine/StorageResetLedger",
  { defaultValue: () => undefined },
);

const recordStore = (field: "attempted" | "deleted" | "created", store: string): Effect.Effect<void> =>
  Effect.flatMap(StorageResetLedgerRef, (ledger) =>
    ledger === undefined
      ? Effect.void
      : Ref.update(ledger, (state) =>
          state[field].includes(store) ? state : { ...state, [field]: [...state[field], store] },
        ),
  );

export const recordStorageDeleteAttempted = (store: string): Effect.Effect<void> =>
  recordStore("attempted", store);

export const recordStorageDeleteRefused = (store: string): Effect.Effect<void> =>
  Effect.flatMap(StorageResetLedgerRef, (ledger) =>
    ledger === undefined
      ? Effect.void
      : Ref.update(ledger, (state) => ({
          ...state,
          attempted: state.attempted.filter((name) => name !== store),
          deleteRefused: true,
        })),
  );

export const recordStorageDeleteAbsent = (store: string): Effect.Effect<void> =>
  Effect.flatMap(StorageResetLedgerRef, (ledger) =>
    ledger === undefined
      ? Effect.void
      : Ref.update(ledger, (state) => ({
          ...state,
          attempted: state.attempted.filter((name) => name !== store),
        })),
  );

export const recordStorageDeleted = (store: string): Effect.Effect<void> => recordStore("deleted", store);

export const recordStorageCreated = (store: string): Effect.Effect<void> => recordStore("created", store);

const withRemediation = <E extends object>(error: E, advice: string): E => {
  const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(error);
  descriptors.remediation = { ...descriptors.remediation, value: advice };
  return Object.create(Object.getPrototypeOf(error), descriptors) as E;
};

// Preserve the tagged error's prototype and fields. Retrying the reset could delete a fresh volume.
const withStartRemediation = <E>(error: E): E => {
  if (typeof error !== "object" || error === null) return error;
  const remediation = Object.getOwnPropertyDescriptor(error, "remediation")?.value;
  if (typeof remediation !== "string") return error;
  return withRemediation(error, `${remediation} ${storageResetStartRemediation}`);
};

export const withStorageResetLedger = Effect.fnUntraced(function* <A, E, R>(
  ledger: Ref.Ref<StorageResetLedger>,
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  // A pending interrupt must not replace the annotated cause.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        restore(effect.pipe(Effect.provideService(StorageResetLedgerRef, ledger))),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const state = yield* Ref.get(ledger);
      const primary = failureOutcomeFromCause(exit.cause);
      const error = primary.kind === "typed" ? primary.error : undefined;
      const inUse = state.deleteRefused && error instanceof VolumeOperationError ? error.inUseBy : undefined;
      const mayHaveDeleted = state.attempted.length > 0 || state.created.length > 0;
      if (inUse === undefined && !mayHaveDeleted) return yield* Effect.failCause(exit.cause);
      return yield* Effect.failCause(
        annotateFailureContext(
          exit.cause,
          {
            storageDeleted: [...state.deleted],
            storageCreated: [...state.created],
            storageDeleteUnconfirmed: state.attempted.filter((store) => !state.deleted.includes(store)),
          },
          (failure) => {
            if (failure instanceof VolumeOperationError && inUse !== undefined) {
              const holders = inUse.length === 0 ? "the container using it" : inUse.join(", ");
              const recovery = mayHaveDeleted
                ? storageResetStartRemediation
                : "Then rerun the same reset, or run `lando start` to bring the stopped services back on their existing data meanwhile.";
              return withRemediation(
                failure,
                `This volume was not deleted and still holds its data. Blocking containers: ${holders}. Remove unmanaged holders with your container runtime. For Lando data helpers, wait for the data operation to finish or run \`lando doctor\`. ${recovery}`,
              );
            }
            return withStartRemediation(failure);
          },
        ),
      );
    }),
  );
});

type ReportedMount = { readonly service: string; readonly target: string };

const reportedStore = (entry: SelectedStore) => {
  const [first, ...rest] = entry.mounts;
  const mounts: [ReportedMount, ...ReportedMount[]] = [
    { service: String(first.service), target: String(first.target) },
    ...rest.map(({ service, target }) => ({ service: String(service), target: String(target) })),
  ];
  return {
    store: entry.store.name,
    scope: entry.store.scope,
    role: entry.role,
    mounts,
    ...(entry.databaseFamily === undefined ? {} : { databaseFamily: entry.databaseFamily }),
  };
};

export const storageResetOutcome = (
  selection: StorageResetSelection,
  ledger: StorageResetLedger,
): StorageResetResult => ({
  reset: selection.reset.map((entry) => ({
    ...reportedStore(entry),
    previous: ledger.deleted.includes(entry.store.name) ? ("removed" as const) : ("absent" as const),
    fresh: ledger.created.includes(entry.store.name) ? ("created" as const) : ("unconfirmed" as const),
  })),
  kept: selection.kept.map((entry) =>
    entry.disposition === "protected"
      ? { ...reportedStore(entry), disposition: "protected" as const, reason: entry.reason }
      : { ...reportedStore(entry), disposition: "not-targeted" as const },
  ),
});
