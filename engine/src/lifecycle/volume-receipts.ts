import { VolumeRemovalProof } from "@lando/container-runtime/volume-removal-engine";
import type { AbsolutePath, VolumeIdentity } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, VolumeReceipts } from "@lando/sdk/services";
import { databaseMigrationUnsettled, settleDatabaseMigration } from "@lando/state-store/database-migration";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { requireExclusiveVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication, volumePublication } from "@lando/state-store/volume-publication";
import { Effect, Layer, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

type GoneVolume = Pick<VolumeIdentity, "coordinationKey" | "nativeName" | "ownerRoot"> &
  Partial<Pick<VolumeIdentity, "generation">>;

// An engine switch also invalidates a 404. Keep the migration and initialization
// evidence with the journal when the client cannot prove which volume disappeared.
const forgetInterruptedRestore = Effect.fnUntraced(
  function* (store: StateStoreShape, volume: GoneVolume) {
    const { coordinationKey } = volume;
    const record = yield* readVolumePublication(store, coordinationKey);
    if (record) {
      const hold = yield* requireExclusiveVolumeLock(coordinationKey, "volume-publication.retire");
      const proof = yield* VolumeRemovalProof;
      if (
        record.nativeName !== volume.nativeName ||
        (record.ownerRoot && record.ownerRoot !== volume.ownerRoot) ||
        (record.engine && !proof) ||
        (proof && (proof.key !== coordinationKey || proof.transactionId !== record.transactionId))
      )
        return false;
      const publication = yield* volumePublication(store, coordinationKey);
      const retired = yield* publication.retire(hold, {
        ...(proof && { engine: proof.identity }),
        ...(volume.generation && { generation: volume.generation }),
      });
      if (!retired) return false;
    }
    if (yield* databaseMigrationUnsettled(store, volume.nativeName))
      yield* settleDatabaseMigration(store, volume);
    return true;
  },
  (effect, _store, volume) =>
    effect.pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.tap((retired) =>
        retired
          ? Effect.void
          : publishCommandWarnings([
              {
                code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
                message: `Lando could not retire recovery records for volume ${volume.nativeName} and kept its initialization receipt.`,
                context: { volume: volume.nativeName },
                remediation:
                  "Check that the original engine is connected and the volume is gone before retrying.",
              },
            ]),
      ),
    ),
);

/** The one function that retires a receipt. Best effort; warns
 *  LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED when the store refuses. */
export const settleGoneVolume = Effect.fn("Lifecycle.settleGoneVolume")(function* (identity: VolumeIdentity) {
  const warnRetireFailed = () =>
    publishCommandWarnings([
      {
        code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
        message: `Could not retire the initialization receipt for deleted volume ${identity.nativeName}.`,
        context: { volume: identity.nativeName },
      },
    ]);
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return yield* warnRetireFailed();
  if (!(yield* forgetInterruptedRestore(store.value, identity))) return;
  const retired = yield* volumeInitialization(store.value, identity).pipe(
    Effect.flatMap((initialization) => initialization.retire),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (retired) return;
  yield* warnRetireFailed();
});

/** A volume is gone and its generation is unknown: retire the receipt recorded under its key
 *  only when it names this volume and owner root. */
export const settleAbsentVolume = Effect.fn("Lifecycle.settleAbsentVolume")(function* (volume: {
  readonly coordinationKey: string;
  readonly nativeName: string;
  readonly ownerRoot: AbsolutePath;
}) {
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return;
  const recorded = yield* readVolumeInitialization(store.value, volume.coordinationKey).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  // Only a missing receipt permits retirement without a generation. An unreadable
  // or conflicting one may name a different lifetime of the same native volume.
  if (recorded === null) return yield* forgetInterruptedRestore(store.value, volume).pipe(Effect.asVoid);
  if (
    recorded === undefined ||
    recorded.identity.coordinationKey !== volume.coordinationKey ||
    recorded.identity.nativeName !== volume.nativeName ||
    recorded.identity.ownerRoot !== volume.ownerRoot
  )
    return;
  yield* settleGoneVolume(recorded.identity);
});

/** The provider-side port that settles volume initialization receipts under its delete lock. */
export const volumeReceiptsLayer = Layer.succeed(
  VolumeReceipts,
  VolumeReceipts.of({
    settleGone: settleGoneVolume,
    settleAbsent: settleAbsentVolume,
  }),
);
