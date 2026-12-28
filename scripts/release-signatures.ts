const BUNDLE_SUFFIX = ".sigstore.json";
const COSIGN_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

export const releaseBundlePath = (blobPath: string): string => `${blobPath}${BUNDLE_SUFFIX}`;

export const cosignBlobCommands = (blobPath: string, certificateIdentityRegexp: string) => {
  const bundlePath = releaseBundlePath(blobPath);
  return {
    sign: ["cosign", "sign-blob", "--yes", "--bundle", bundlePath, blobPath],
    verify: [
      "cosign",
      "verify-blob",
      "--certificate-identity-regexp",
      certificateIdentityRegexp,
      "--certificate-oidc-issuer",
      COSIGN_OIDC_ISSUER,
      "--bundle",
      bundlePath,
      blobPath,
    ],
  } as const;
};

if (import.meta.main) {
  const [, , manifestPath, identityRegexp] = process.argv;
  if (manifestPath === undefined) throw new TypeError("An update manifest path is required.");
  try {
    const { releaseSignaturePolicy, verifySigstoreBlob } = await import("../engine/src/update/sigstore.ts");
    const [manifest, bundle] = await Promise.all([
      Bun.file(manifestPath).bytes(),
      Bun.file(releaseBundlePath(manifestPath)).bytes(),
    ]);
    verifySigstoreBlob(
      manifest,
      bundle,
      identityRegexp === undefined
        ? releaseSignaturePolicy
        : { ...releaseSignaturePolicy, subjectAlternativeName: new RegExp(identityRegexp, "u") },
    );
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    console.error(
      `Lando's updater could not verify ${manifestPath}: ${cause.message}\n` +
        "If cosign is older than 3, upgrade it and sign again. If the embedded trust root is older than Sigstore's current root, bump @sigstore/tuf, regenerate, and rebuild before releasing.",
    );
    process.exitCode = 1;
  }
}
