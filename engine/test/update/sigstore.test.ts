import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { releaseSignaturePolicy, verifySigstoreBlob } from "../../src/update/sigstore.ts";
import { defaultVerifyManifestSignature, verifyManifestSignature } from "../../src/update/verify.ts";

const fixture = join(import.meta.dirname, "fixtures", "goreleaser");
const [checksums, bundle] = await Promise.all([
  Bun.file(join(fixture, "checksums.txt")).bytes(),
  Bun.file(join(fixture, "checksums.txt.sigstore.json")).bytes(),
]);
const goreleaserPolicy = {
  subjectAlternativeName:
    /^https:\/\/github[.]com\/goreleaser\/goreleaser\/[.]github\/workflows\/release[.]yml@refs\/tags\/v2[.]20[.]7$/u,
  extensions: { issuer: "https://token.actions.githubusercontent.com" },
};

test("verifies a real keyless blob bundle using the embedded public-good root", () => {
  expect(() => verifySigstoreBlob(checksums, bundle, goreleaserPolicy)).not.toThrow();
});

test.each([
  ["tampered bytes", () => Uint8Array.of(0, ...checksums), goreleaserPolicy, "SIGNATURE_ERROR"],
  [
    "wrong workflow identity",
    () => checksums,
    { ...goreleaserPolicy, subjectAlternativeName: /^https:\/\/example[.]invalid$/u },
    "UNTRUSTED_SIGNER_ERROR",
  ],
  [
    "wrong OIDC issuer",
    () => checksums,
    { ...goreleaserPolicy, extensions: { issuer: "https://example.invalid" } },
    "UNTRUSTED_SIGNER_ERROR",
  ],
] as const)("refuses %s in a real keyless blob bundle", (_name, bytes, policy, code) => {
  expect(() => verifySigstoreBlob(bytes(), bundle, policy)).toThrow(expect.objectContaining({ code }));
});

test("the default updater refuses another repository's valid release signature", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      verifyManifestSignature(defaultVerifyManifestSignature, {
        manifestUrl: "https://example.invalid/next.json",
        manifestBytes: checksums,
        signatureUrl: "https://example.invalid/next.json.sigstore.json",
        signatureBytes: bundle,
      }),
    ),
  );

  expect(Result.isFailure(result) && result.failure._tag).toBe("UpdateSignatureVerificationError");
});

test.each([
  ["https://github.com/lando/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0", true],
  ["https://github.com/fork/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview-extra/.github/workflows/release.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview/.github/workflows/release.yml@refs/heads/main", false],
  ["https://github.com/lando/v4-preview/.github/workflows/ci.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview/.github/workflows/release-yml@refs/tags/v4.0.0", false],
] as const)("applies tag release trust to %s", (identity, trusted) => {
  expect(releaseSignaturePolicy.subjectAlternativeName.test(identity)).toBe(trusted);
});
