import { mapFailures } from "@lando/sdk/command-result";
import { AbsolutePath, AppCheckpointInfo, SnapshotHandle, appIdentityKey } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import { checkpointOwnerDirectory } from "./checkpoint-store.ts";
import type { SnapshotPersistence } from "./snapshot-catalog.ts";
import { containedCatalogPath, requireSafeSegment, stateFailure } from "./snapshot-paths.ts";

export const RECOVERY_JOURNAL = "apps-gc.json";
export const RECOVERY_JOURNAL_VERSION = 1;

/** A hold, never permission to resume deletion. Standalone snapshots have no checkpoint pin. */
export const PendingRecovery = Schema.Struct({
  root: AbsolutePath,
  dataRoot: AbsolutePath,
  checkpoints: Schema.Array(AppCheckpointInfo),
  snapshots: Schema.Array(SnapshotHandle),
});
export type PendingRecovery = typeof PendingRecovery.Type;
export const recoveryTransitions = defineTransitions<"absent" | "present" | "changed">()({
  remember: { from: ["absent", "present"], to: "present" },
  complete: { from: ["present"], to: "absent" },
});

const sameRecovery = Schema.toEquivalence(PendingRecovery);
const journalFailure = (cause: unknown) => stateFailure("checkpoint-gc-journal", cause);
// A replacement at the same physical address must not escape a hold by changing app or scope.
const address = (handle: SnapshotHandle) => JSON.stringify([handle.ownerKey, handle.store.store, handle.id]);

export const recoveryJournal = Effect.fnUntraced(function* (access: SnapshotPersistence, ownerKey: string) {
  const directory = yield* checkpointOwnerDirectory(access, ownerKey);
  const bucket = yield* access.stateStore
    .open({
      root: { path: AbsolutePath.make(directory) },
      key: RECOVERY_JOURNAL,
      schema: PendingRecovery,
      version: RECOVERY_JOURNAL_VERSION,
      codec: "json",
      onCorrupt: "fail",
    })
    .pipe(mapFailures(journalFailure));
  const read = bucket.get.pipe(mapFailures(journalFailure));
  const pending = yield* read;
  if (
    pending !== null &&
    (appIdentityKey("owner", pending.root) !== ownerKey ||
      pending.dataRoot !== (yield* containedCatalogPath(access.paths.roots.userDataRoot, [])) ||
      pending.checkpoints.length + pending.snapshots.length === 0 ||
      pending.checkpoints.some(
        ({ owner }) =>
          owner.appRoot !== pending.root ||
          (owner.dataRoot !== undefined && owner.dataRoot !== pending.dataRoot),
      ) ||
      pending.snapshots.some((handle) => handle.ownerKey !== ownerKey || handle.store.scope === "global") ||
      new Set(pending.snapshots.map(address)).size !== pending.snapshots.length ||
      new Set(pending.checkpoints.map(({ id }) => id)).size !== pending.checkpoints.length)
  )
    return yield* Effect.fail(journalFailure(ownerKey));
  for (const handle of pending?.snapshots ?? []) {
    yield* requireSafeSegment(handle.store.store);
    yield* requireSafeSegment(handle.id);
  }

  const change = (expected: PendingRecovery | null, next: PendingRecovery | null) =>
    bucket
      .transition({
        transitions: recoveryTransitions,
        operation: next === null ? "complete" : "remember",
        state: (current) => {
          if (current === null) return expected === null ? "absent" : "changed";
          return expected !== null && sameRecovery(current, expected) ? "present" : "changed";
        },
        next: () => next,
        illegal: journalFailure,
      })
      .pipe(mapFailures(journalFailure));
  const remember = Effect.fnUntraced(function* (
    selection: PendingRecovery,
    expected: PendingRecovery | null,
  ) {
    // Even a retry that only has the journal left must retain its identities until completion.
    const handles = [...(expected?.snapshots ?? []), ...selection.snapshots];
    const snapshots = new Map(handles.map((handle) => [address(handle), handle]));
    const batch = { ...selection, snapshots: [...snapshots.values()] };
    yield* change(expected, batch);
    const check = read.pipe(
      Effect.flatMap((current) =>
        current !== null && sameRecovery(current, batch)
          ? Effect.void
          : Effect.fail(journalFailure(ownerKey)),
      ),
    );
    return { check, complete: change(batch, null) };
  });
  const held = new Set(pending?.snapshots.map(address));
  const pins = new Map<string, AppCheckpointInfo | null>();
  for (const checkpoint of pending?.checkpoints ?? []) {
    pins.set(checkpoint.id, checkpoint);
    for (const { handle } of checkpoint.members) held.add(address(handle));
  }
  return {
    pending,
    pins,
    holds: (handle: SnapshotHandle) => held.has(address(handle)),
    remember,
    purge: pending === null ? Effect.void : change(pending, null),
  };
});
