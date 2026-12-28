import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const fixtureReleaseIdentityRegexp =
  "^https://github[.]com/goreleaser/goreleaser/[.]github/workflows/release[.]yml@refs/tags/v2[.]20[.]7$";

export const writeSignedUpdateManifestFixture = async (
  dist: string,
  format: "current" | "legacy" = "current",
) => {
  // Publication verifies the exact signed bytes without interpreting the blob as JSON.
  const fixture = join(import.meta.dirname, "../../../../engine/test/update/fixtures/goreleaser");
  await copyFile(join(fixture, "checksums.txt"), join(dist, "update-manifest.json"));
  const bundlePath = join(dist, "update-manifest.json.sigstore.json");
  if (format === "current") {
    await copyFile(join(fixture, "checksums.txt.sigstore.json"), bundlePath);
  } else {
    await writeFile(
      bundlePath,
      JSON.stringify({ base64Signature: "ZmFrZQ==", cert: "ZmFrZQ==", rekorBundle: {} }),
    );
  }
};
