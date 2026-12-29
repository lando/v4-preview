import type { AppCheckpointInfo, AppIdentity } from "@lando/sdk/schema";
import { PathsService, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { advanceCheckpointEntry, checkpointEntry, checkpointOwnerDirectory } from "./checkpoint-store.ts";
import { RECOVERY_JOURNAL, recoveryJournal } from "./recovery-journal.ts";
import { type SnapshotPersistence, readSnapshotDirectory } from "./snapshot-catalog.ts";

export const checkpointPersistence = Effect.gen(function* () {
  return { paths: yield* PathsService, stateStore: yield* StateStore };
});

export const checkpointEntries = Effect.fnUntraced(function* (
  access: SnapshotPersistence,
  owner: AppIdentity,
  kind: "manifest" | "retirement",
) {
  const suffix = kind === "manifest" ? ".json" : ".removing.json";
  const directory = yield* checkpointOwnerDirectory(access, owner);
  const records: AppCheckpointInfo[] = [];
  for (const { name } of yield* readSnapshotDirectory(directory)) {
    if (name === RECOVERY_JOURNAL || !name.endsWith(suffix)) continue;
    if (kind === "manifest" && name.endsWith(".removing.json")) continue;
    const { read } = yield* checkpointEntry(access, { owner, id: name.slice(0, -suffix.length) }, kind);
    const record = yield* read;
    if (record !== null) records.push(record);
  }
  return records;
});

export const hasCheckpointsToPurge = Effect.fn("DataMover.hasCheckpointsToPurge")(function* (
  owner: AppIdentity,
) {
  const directory = yield* checkpointOwnerDirectory(yield* checkpointPersistence, owner);
  return (yield* readSnapshotDirectory(directory)).some(({ name }) => name.endsWith(".json"));
});

export const readCheckpointsToPurge = Effect.fn("DataMover.readCheckpointsToPurge")(function* (
  owner: AppIdentity,
) {
  const access = yield* checkpointPersistence;
  const journal = yield* recoveryJournal(access, owner.ownerKey);
  const manifests = yield* checkpointEntries(access, owner, "manifest");
  const retirements = yield* checkpointEntries(access, owner, "retirement");
  return { manifests, retirements, journal };
});

/** Retire manifests before the enclosing owner purge removes their snapshots. */
export const purgeCheckpointManifests = Effect.fn("DataMover.purgeCheckpointManifests")(function* (
  owner: AppIdentity,
) {
  const access = yield* checkpointPersistence;
  const { manifests, retirements, journal } = yield* readCheckpointsToPurge(owner);
  for (const record of manifests) {
    const { bucket } = yield* checkpointEntry(access, record);
    yield* advanceCheckpointEntry(bucket, "remove", record);
  }
  for (const record of retirements) {
    const { bucket } = yield* checkpointEntry(access, record, "retirement");
    yield* advanceCheckpointEntry(bucket, "complete", record);
  }
  yield* journal.purge;
  return journal.pending !== null || manifests.length > 0 || retirements.length > 0;
});
