import { basename } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { causeMessage } from "@lando/sdk/errors";
import type { UpdateManifestBinary } from "@lando/sdk/schema";
import { Effect } from "effect";
import { UpdateChecksumVerificationError, UpdateSignatureVerificationError } from "./errors.ts";

export interface UpdateManifestSignatureInput {
  readonly manifestUrl: string;
  readonly manifestBytes: Uint8Array;
  readonly signatureUrl: string;
  readonly signatureBytes: Uint8Array;
}

export type UpdateManifestSignatureVerifier = (
  input: UpdateManifestSignatureInput,
) => Effect.Effect<void, unknown>;

export const defaultVerifyManifestSignature: UpdateManifestSignatureVerifier = ({
  manifestBytes,
  signatureBytes,
}) =>
  Effect.tryPromise({
    try: async () => {
      const { releaseSignaturePolicy, verifySigstoreBlob } = await import("./sigstore.ts");
      verifySigstoreBlob(manifestBytes, signatureBytes, releaseSignaturePolicy);
    },
    catch: (cause) => cause,
  });

export const verifyManifestSignature = (
  verifier: UpdateManifestSignatureVerifier,
  input: UpdateManifestSignatureInput,
): Effect.Effect<void, UpdateSignatureVerificationError> =>
  verifier(input).pipe(
    mapFailures(
      (cause) =>
        new UpdateSignatureVerificationError({
          message: `Update manifest signature verification failed for ${input.manifestUrl}: ${causeMessage(cause)}`,
          manifestUrl: input.manifestUrl,
          signatureUrl: input.signatureUrl,
          remediation:
            "Retry `lando update`. If this Lando installation is very old and verification still fails, reinstall using the official installer; the embedded Sigstore trust root may be outdated.",
          cause,
        }),
    ),
  );

export const verifyUpdateBinary = Effect.fnUntraced(function* (
  binary: UpdateManifestBinary,
  bytes: Uint8Array,
) {
  const artifact = basename(URL.parse(binary.url)?.pathname ?? binary.url);
  const remediation = "Retry `lando update` from a trusted channel to download the official release binary.";
  if (bytes.byteLength !== binary.size) {
    return yield* new UpdateChecksumVerificationError({
      message: `Downloaded update artifact ${artifact} does not match the signed manifest size.`,
      artifact,
      expected: String(binary.size),
      actual: String(bytes.byteLength),
      remediation,
    });
  }
  const actual = sha256Hex(bytes);
  const expected = binary.sha256;
  if (actual !== expected) {
    return yield* new UpdateChecksumVerificationError({
      message: `Downloaded update artifact ${artifact} does not match the signed manifest checksum.`,
      artifact,
      expected,
      actual,
      remediation,
    });
  }
});
