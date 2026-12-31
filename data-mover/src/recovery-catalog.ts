import { DataTransferError } from "@lando/sdk/errors";
import { type AbsolutePath, appIdentityKey, snapshotHandle } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { advanceCheckpointEntry, checkpointEntry, liveCheckpointRefs } from "./checkpoint-store.ts";
import { recoveryJournal } from "./recovery-journal.ts";
import { prepareNativeRemoval } from "./recovery-native.ts";
import { readRecoveryOwner } from "./recovery-owner.ts";
import { withSnapshotLocks } from "./snapshot-lock.ts";
import { snapshotStoreIdentity } from "./snapshot-paths.ts";
import { removeLockedSnapshot } from "./snapshot-removal.ts";

export { prepareSnapshotForget } from "./forget-snapshot.ts";
export { recoveryRecordingOwners } from "./recovery-native.ts";
export { recoveryInventory } from "./recovery-owner.ts";

const changed = () =>
  new DataTransferError({
    operation: "purge-recovery",
    message: "The app folder or its recovery catalog changed after confirmation.",
    remediation: "Run `lando apps:gc` again and review the remaining checkpoints and snapshots.",
  });

/** The caller holds the app mutation lock. Lock missing members too, then validate the entire
 * confirmed set before releasing a single pin. Never sweep a directory for additional payloads. */
export const prepareConfirmedRecovery = Effect.fn("DataMover.prepareConfirmedRecovery")(function* (
  root: AbsolutePath,
  approval: string,
  stillMissing: Effect.Effect<boolean>,
) {
  const access = { paths: yield* PathsService, stateStore: yield* StateStore };
  const registry = yield* RuntimeProviderRegistry;
  const read = readRecoveryOwner(access, appIdentityKey("owner", root));
  const before = yield* read;
  if (before?.approval !== approval || before.root !== root) return yield* Effect.fail(changed());
  const handles = [
    ...before.snapshots.map(snapshotHandle),
    ...(before.pending?.snapshots ?? []),
    ...[...before.manifests, ...before.retirements].flatMap((entry) =>
      entry.members.map(({ handle }) => handle),
    ),
  ];
  const requireMissing = stillMissing.pipe(
    Effect.flatMap((missing) => (missing ? Effect.void : Effect.fail(changed()))),
  );
  const validate = Effect.gen(function* () {
    const current = yield* read;
    if (current?.approval !== approval) return yield* Effect.fail(changed());
    yield* requireMissing;
    return current;
  });
  // Release the member locks before teardown acquires volume locks or publishes events.
  const removals = yield* withSnapshotLocks(access.stateStore, handles, () =>
    Effect.gen(function* () {
      const prepared = [];
      for (const info of before.snapshots) {
        const confirmedNative =
          info.native === undefined
            ? undefined
            : yield* prepareNativeRemoval(
                { identity: yield* snapshotStoreIdentity(access), dataRoot: before.dataRoot },
                registry,
                info,
              );
        yield* liveCheckpointRefs(access, info);
        prepared.push({ info, confirmedNative });
      }
      yield* validate;
      return prepared;
    }),
  );
  const remove = withSnapshotLocks(access.stateStore, handles, (locks) =>
    Effect.gen(function* () {
      // Event subscribers ran without the member locks. Recheck every image before retiring any manifest.
      for (const { confirmedNative } of removals)
        if (confirmedNative !== undefined) yield* confirmedNative.recheck;
      const current = yield* validate;
      // One atomic hold covers even the members of manifests we have not retired yet.
      const records = new Map(
        [...current.manifests, ...current.retirements].map((entry) => [entry.id, entry]),
      );
      const journal = yield* recoveryJournal(access, appIdentityKey("owner", root));
      const batch = yield* journal.remember(
        {
          root,
          dataRoot: current.dataRoot,
          checkpoints: [...records.values()],
          snapshots: current.snapshots.map(snapshotHandle),
        },
        current.pending,
      );
      const check = batch.check.pipe(Effect.andThen(requireMissing));
      for (const record of current.manifests) {
        const { bucket } = yield* checkpointEntry(access, record);
        yield* check;
        yield* advanceCheckpointEntry(bucket, "remove", record);
      }
      for (const { info, confirmedNative } of removals) {
        if ((yield* liveCheckpointRefs(access, info)).length > 0) return yield* Effect.fail(changed());
        yield* removeLockedSnapshot(access, locks, {
          info,
          confirmedNative,
          archives: current.archives,
          check,
        });
      }
      for (const record of current.ordinaryRetirements) {
        const { bucket } = yield* checkpointEntry(access, record, "retirement");
        yield* check;
        yield* advanceCheckpointEntry(bucket, "complete", record);
      }
      yield* requireMissing;
      yield* batch.complete;
      return removals.length;
    }),
  );
  return { apps: before.apps, remove };
});
