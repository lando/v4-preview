import { ProviderInternalError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { providerImages } from "./generated/provider-images.ts";

/**
 * A helper image the data plane runs only by pinned digest reference. The
 * `ref` is `<image>@<digest>`; acquisition must report `digest` before the
 * helper container is created.
 */
export interface PinnedHelperImage {
  readonly ref: string;
  readonly digest: string;
}

const pinnedHelperImage = (entry: {
  readonly image: string;
  readonly digest: string;
}): PinnedHelperImage => ({
  ref: `${entry.image}@${entry.digest}`,
  digest: entry.digest,
});

/** Shell helper for native snapshot commits and DataMover volume transfers. */
export const dataHelperImage: PinnedHelperImage = pinnedHelperImage(providerImages.images.dataHelper);

/** Bun helper for the volume-ownership witness and the Windows file-sync target. */
export const volumeWitnessImage: PinnedHelperImage = pinnedHelperImage(providerImages.images.volumeWitness);

/** Pinned sqlite3 helper for file-backed SQL plugin targets. */
export const sqliteHelperImage: PinnedHelperImage = pinnedHelperImage(providerImages.images.sqliteHelper);

/**
 * Verify that an acquired helper image matches its pinned digest. Fails closed on any
 * mismatch or missing digest.
 */
export const verifyPinnedHelperDigest = (input: {
  readonly helper: PinnedHelperImage;
  readonly actualDigest: string | undefined;
  readonly providerId: string;
  readonly operation: string;
}): Effect.Effect<void, ProviderInternalError> =>
  input.actualDigest === input.helper.digest
    ? Effect.void
    : Effect.fail(
        new ProviderInternalError({
          providerId: input.providerId,
          operation: input.operation,
          message: "Lando refused to run its helper because the image doesn't match its verified digest.",
          remediation:
            "Check network and registry access, then retry. Lando only runs data-plane helpers from pinned image digests; run `lando doctor` if the problem persists.",
          details: {
            reference: input.helper.ref,
            expectedDigest: input.helper.digest,
            ...(typeof input.actualDigest === "string" && /^sha256:[0-9a-f]{64}$/u.test(input.actualDigest)
              ? { actualDigest: input.actualDigest }
              : {}),
          },
        }),
      );
