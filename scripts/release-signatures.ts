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
