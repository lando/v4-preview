import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { type VerificationPolicy, Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { sigstoreTrustedRoot } from "./generated/sigstore-trusted-root.ts";

export const releaseSignaturePolicy = {
  subjectAlternativeName:
    /^https:\/\/github[.]com\/lando\/v4-preview\/[.]github\/workflows\/release[.]yml@refs\/tags\/.+$/u,
  extensions: { issuer: "https://token.actions.githubusercontent.com" },
} as const satisfies VerificationPolicy;

const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(sigstoreTrustedRoot)), {
  ctlogThreshold: 1,
  timestampThreshold: 1,
  tlogThreshold: 1,
});

export const verifySigstoreBlob = (
  bytes: Uint8Array,
  bundleBytes: Uint8Array,
  policy: VerificationPolicy,
): void => {
  const json: unknown = JSON.parse(new TextDecoder().decode(bundleBytes));
  const bundle = bundleFromJSON(json);
  if (bundle.content.$case !== "messageSignature") {
    // DSSE verifies its embedded payload, not the detached manifest bytes.
    throw new TypeError("Expected a detached Sigstore blob signature.");
  }
  verifier.verify(toSignedEntity(bundle, Buffer.from(bytes)), policy);
};
