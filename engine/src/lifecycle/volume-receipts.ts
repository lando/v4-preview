import { VolumeRemovalProof, settleVolumeRecords } from "@lando/container-runtime/volume-removal-engine";
import type { VolumeIdentity } from "@lando/sdk/schema";
import { StateStore, VolumeReceipts } from "@lando/sdk/services";
import { Effect, Layer, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";

type AbsentVolume = Pick<VolumeIdentity, "coordinationKey" | "nativeName" | "ownerRoot">;

const settleVolume = Effect.fnUntraced(function* (volume: VolumeIdentity | AbsentVolume) {
  const state = yield* Effect.serviceOption(StateStore);
  if (Option.isSome(state)) {
    const proof = yield* VolumeRemovalProof;
    const settle = settleVolumeRecords(state.value, volume, proof);
    // The port cannot fail. Return the full exit to this locked observation only.
    if (proof) {
      proof.settlement = yield* Effect.exit(settle);
      return;
    }
    if (yield* settle.pipe(Effect.catch(() => Effect.succeed(false)))) return;
  }
  yield* publishCommandWarnings([
    {
      code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
      message: `Lando could not retire all recovery records for volume ${volume.nativeName}.`,
      context: { volume: volume.nativeName },
      remediation: "Check that the original engine is connected and the volume is gone before retrying.",
    },
  ]);
});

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
