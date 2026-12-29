import { VolumeRemovalProof } from "@lando/container-runtime/volume-removal-engine";
import type { VolumeIdentity } from "@lando/sdk/schema";
import { StateStore, VolumeReceipts } from "@lando/sdk/services";
import { databaseMigrationUnsettled, settleDatabaseMigration } from "@lando/state-store/database-migration";
import {
  planVolumeInitializationWrite,
  readVolumeInitialization,
  volumeInitialization,
} from "@lando/state-store/volume-initialization";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import {
  planVolumePublicationWrite,
  readVolumePublication,
  volumePublication,
} from "@lando/state-store/volume-publication";
import { Effect, Layer, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

type AbsentVolume = Pick<VolumeIdentity, "coordinationKey" | "nativeName" | "ownerRoot">;

const settleVolume = Effect.fnUntraced(
  function* (volume: VolumeIdentity | AbsentVolume) {
    const state = yield* Effect.serviceOption(StateStore);
    if (Option.isNone(state)) return false;
    const store = state.value;
    const { coordinationKey, nativeName, ownerRoot } = volume;
    const record = yield* readVolumePublication(store, coordinationKey);
    const proof = yield* VolumeRemovalProof;
    if (proof && (proof.key !== coordinationKey || proof.transactionId !== record?.transactionId))
      return false;

    // An absence supplies the key, name and owner, but only the receipt can supply
    // the missing generation. Check the resulting identity against the whole receipt.
    const receipt = yield* readVolumeInitialization(store, coordinationKey);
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

    // The physical lock covers all three records. The caller treats a missing journal
    // as permission to reuse the name, so retire it only after both other writes succeed.
    const hold = record
      ? yield* requireExclusiveVolumeLock(coordinationKey, "volume-publication.retire")
      : undefined;
    if (yield* databaseMigrationUnsettled(store, nativeName)) yield* settleDatabaseMigration(store, volume);
    if (receipt) {
      const initialization = yield* volumeInitialization(store, receipt.identity);
      if (!(yield* initialization.retire)) return false;
    }
    if (!hold) return true;
    const publication = yield* volumePublication(store, coordinationKey);
    return yield* publication.retire(hold, options);
  },
  (effect, volume) =>
    effect.pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.flatMap((retired) =>
        retired
          ? Effect.void
          : publishCommandWarnings([
              {
                code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
                message: `Lando could not retire all recovery records for volume ${volume.nativeName}.`,
                context: { volume: volume.nativeName },
                remediation:
                  "Check that the original engine is connected and the volume is gone before retrying.",
              },
            ]),
      ),
    ),
);

export const settleGoneVolume = Effect.fn("Lifecycle.settleGoneVolume")(function* (identity: VolumeIdentity) {
  yield* settleVolume(identity);
});

export const settleAbsentVolume = Effect.fn("Lifecycle.settleAbsentVolume")(function* ({
  coordinationKey,
  nativeName,
  ownerRoot,
}: AbsentVolume) {
  yield* settleVolume({ coordinationKey, nativeName, ownerRoot });
});

/** The provider-side port that settles volume initialization receipts under its delete lock. */
export const volumeReceiptsLayer = Layer.succeed(
  VolumeReceipts,
  VolumeReceipts.of({
    settleGone: settleGoneVolume,
    settleAbsent: settleAbsentVolume,
  }),
);
