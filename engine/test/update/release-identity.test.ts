import { expect, test } from "bun:test";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { defaultVerifyManifestSignature, verifyManifestSignature } from "../../src/update/verify.ts";

const encoder = new TextEncoder();

test.each([
  ["https://github.com/lando/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0", true],
  ["https://github.com/fork/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview-extra/.github/workflows/release.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview/.github/workflows/release.yml@refs/heads/main", false],
  ["https://github.com/lando/v4-preview/.github/workflows/ci.yml@refs/tags/v4.0.0", false],
  ["https://github.com/lando/v4-preview/.github/workflows/release-yml@refs/tags/v4.0.0", false],
] as const)("applies tag release trust to %s", async (identity, trusted) => {
  const result = await Effect.runPromise(
    verifyManifestSignature(defaultVerifyManifestSignature, {
      manifestUrl: "https://example.invalid/next.json",
      manifestBytes: encoder.encode("{}"),
      signatureUrl: "https://example.invalid/next.json.sig",
      signatureBytes: encoder.encode("fixture signature"),
      certificateUrl: "https://example.invalid/next.json.crt",
      certificateBytes: encoder.encode(identity),
    }).pipe(
      Effect.provideService(ProcessRunner, {
        // Exercise the identity regexp at the cosign boundary without obtaining live certificates.
        run: ({ cmd, args = [] }) =>
          Effect.promise(async () => {
            const patternIndex = args.indexOf("--certificate-identity-regexp");
            const certIndex = args.indexOf("--certificate");
            const pattern = args[patternIndex + 1];
            const cert = args[certIndex + 1];
            if (
              cmd !== "cosign" ||
              args[0] !== "verify-blob" ||
              patternIndex === -1 ||
              certIndex === -1 ||
              pattern === undefined ||
              cert === undefined
            ) {
              throw new Error("Expected cosign certificate verification");
            }
            const matches = new RegExp(pattern).test(await Bun.file(cert).text());
            return { exitCode: matches ? 0 : 1, stdout: "", stderr: "" };
          }),
        stream: () => {
          throw new Error("Unexpected stream");
        },
        streamWithExit: () => {
          throw new Error("Unexpected stream");
        },
      }),
      Effect.result,
    ),
  );

  if (trusted) {
    expect(Result.isSuccess(result)).toBe(true);
  } else {
    expect(Result.isFailure(result) && result.failure._tag).toBe("UpdateSignatureVerificationError");
  }
});
