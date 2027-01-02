import type { EngineIdentity, VolumeIdentity } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { databaseMigrationUnsettled, settleDatabaseMigration } from "@lando/state-store/database-migration";
import {
  planVolumeInitializationWrite,
  readVolumeInitialization,
  volumeInitialization,
} from "@lando/state-store/volume-initialization";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import {
  type VolumePublicationRecord,
  planVolumePublicationWrite,
  readVolumePublication,
  volumePublication,
} from "@lando/state-store/volume-publication";
import { Effect } from "effect";

export type RemovalProof = {
  readonly key: string;
  readonly providerId: string;
  readonly transactionId: string;
  readonly identity: EngineIdentity;
};

type AbsentVolume = Pick<VolumeIdentity, "coordinationKey" | "nativeName" | "ownerRoot">;

export const isUnboundNativePublication = (record: VolumePublicationRecord | null): boolean =>
  record?.providerId === "lando" && record.operation === "restore-native" && record.engine === undefined;

export const volumeCleanupAdvice = (cause?: unknown) =>
  cause === undefined
    ? "Check that the app root and Lando data directory match the original volume's records."
    : storeErrorRemediation(cause, "Check free space and write access to your Lando data directory.");

/** Teardown and recovery must settle the same records before the name can be reused. */
export const settleVolumeRecords = Effect.fnUntraced(function* (
  store: StateStoreShape,
  volume: VolumeIdentity | AbsentVolume,
  proof?: RemovalProof,
) {
  const { coordinationKey, nativeName, ownerRoot } = volume;
  const record = yield* readVolumePublication(store, coordinationKey);
  if (isUnboundNativePublication(record)) return false;
  if (
    proof &&
    (proof.key !== coordinationKey ||
      proof.providerId !== record?.providerId ||
      proof.transactionId !== record.transactionId ||
      proof.identity.fingerprint !== record.engine?.fingerprint)
  )
    return false;

  // An absence has no generation. A bound journal must corroborate the receipt's
  // generation; a name alone cannot tell whether this is a replacement's receipt.
  const receipt = yield* readVolumeInitialization(store, coordinationKey);
  if (receipt && proof && !("generation" in volume) && !record?.generation) return false;
  const identity = "generation" in volume ? volume : receipt && { ...receipt.identity, ...volume };
  if (identity && !planVolumeInitializationWrite(receipt, identity, { operation: "retire" }).result)
    return false;
  const options = {
    ...(proof && { engine: proof.identity }),
    ...(identity && { generation: identity.generation }),
  };
  if (
    record &&
    (record.nativeName !== nativeName ||
      (record.ownerRoot && record.ownerRoot !== ownerRoot) ||
      !planVolumePublicationWrite(record, coordinationKey, { operation: "retire", ...options }).result)
  )
    return false;

  // Under the physical lock, a missing journal authorizes reuse. Retire it last.
  const hold = record
    ? yield* requireExclusiveVolumeLock(coordinationKey, "volume-publication.retire")
    : undefined;
  if (hold && hold.nativeName !== nativeName) return false;
  if (yield* databaseMigrationUnsettled(store, nativeName)) yield* settleDatabaseMigration(store, volume);
  if (receipt) {
    const initialization = yield* volumeInitialization(store, receipt.identity);
    if (!(yield* initialization.retire)) return false;
  }
  if (!hold) return true;
  const publication = yield* volumePublication(store, coordinationKey);
  return yield* publication.retire(hold, options);
});
