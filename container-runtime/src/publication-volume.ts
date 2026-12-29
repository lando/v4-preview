import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeLocator, VolumeRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { VolumeObservationProvider } from "./native-volume-identity.ts";
import { locateVolume } from "./volume-observation.ts";

interface LockedVolume {
  readonly ref: VolumeRef;
  readonly key: string;
  readonly name: string;
}

export type PublicationVolume = ReturnType<typeof guardPublicationVolume>;

/**
 * A transfer has no plan to prove ownership for settlement. Once presence is lost,
 * even its discard finalizer must not mount what might now be a replacement volume.
 */
export const guardPublicationVolume = (providerId: string, { ref, key, name }: LockedVolume) => {
  let refusal: VolumeOperationError | undefined;
  const recovery =
    "Do not repeat the restore. Run `lando start` in the app that owns the volume, on the original engine, to finish recovery.";
  const requirePresent = Effect.fnUntraced(function* (locator: VolumeLocator) {
    if (refusal) return yield* refusal;
    const matches = locator.coordinationKey === key && locator.nativeName === name;
    if (matches && locator.presence === "present") return;
    const absent = matches && locator.presence === "absent";
    refusal = new VolumeOperationError({
      providerId,
      operation: "locateVolume",
      message: absent
        ? "The volume is missing and its recovery records must be settled before it can be recreated."
        : "Lando could not confirm that the volume awaiting recovery still exists.",
      remediation: absent ? recovery : `Run \`lando doctor\` to check the container runtime. ${recovery}`,
    });
    return yield* refusal;
  });

  // The mounting client can differ from the one that located the volume for the lock.
  const confirm = Effect.fnUntraced(function* (
    client: VolumeObservationProvider,
    confirmEngine: Effect.Effect<void, ProviderError>,
  ) {
    if (refusal) return yield* refusal;
    yield* confirmEngine;
    const locator = yield* locateVolume(client, ref, { metadataOnly: true });
    yield* confirmEngine;
    yield* requirePresent(locator);
  });
  return { key, name, requirePresent, confirm } as const;
};
