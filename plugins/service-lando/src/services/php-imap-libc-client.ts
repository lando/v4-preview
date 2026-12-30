import { buildDownload } from "./_build-download.ts";

/**
 * Debian trixie dropped `libc-client2007e-dev`. The PHP imap extension still
 * links against that library, so trixie builds install the last bookworm
 * uw-imap debs from a pinned snapshot.
 */
const SNAPSHOT = "20260101T000000Z";
const POOL = `https://snapshot.debian.org/archive/debian/${SNAPSHOT}/pool/main/u/uw-imap`;
const PACKAGES = ["mlock", "libc-client2007e", "libc-client2007e-dev"] as const;

type ImapLibcClientArch = "amd64" | "arm64";

const releases = {
  amd64: {
    version: "2007f~dfsg-7+b2",
    hashes: [
      "84910cef9e203488b040c99ef9c84a96653acff87d05492b23b738cde3d6e4b6",
      "46bd59ac3b824f0e31d313d395b076b6072cb03747b9db377e2f4b452fc148be",
      "d02d4da9af469b33fc86db103997108e5de4f41ac9234be30294328dae07c49a",
    ],
  },
  arm64: {
    version: "2007f~dfsg-7+b1",
    hashes: [
      "2963eca9058e88d520b43fbea94bcfab5f774f76cdc1f5b990b27a7c538a338b",
      "31740e4aee1d841a0bb4a55f501c20369bde6df27c785a401bb7136b92bef8bd",
      "93ff2e696dc88202e217aa9bfc078b95d306b5b81e3026b3018b697d1be7336d",
    ],
  },
} as const;

const artifactsFor = (arch: ImapLibcClientArch) => {
  const release = releases[arch];
  return PACKAGES.map((name, index) => {
    const filename = `${name}_${release.version}_${arch}.deb`;
    return {
      package: name,
      filename,
      url: `${POOL}/${filename}`,
      sha256: release.hashes[index],
    };
  });
};

export const PHP_IMAP_LIBC_CLIENT_PINS = {
  snapshot: SNAPSHOT,
  amd64: { version: releases.amd64.version, artifacts: artifactsFor("amd64") },
  arm64: { version: releases.arm64.version, artifacts: artifactsFor("arm64") },
} as const;

const installFor = (arch: ImapLibcClientArch): string => {
  const artifacts = PHP_IMAP_LIBC_CLIENT_PINS[arch].artifacts;
  const files = artifacts.map((artifact, index) => ({
    ...artifact,
    path: `/tmp/lando-imap/${String(index)}.deb`,
  }));
  return [
    "mkdir -p /tmp/lando-imap",
    ...files.map((artifact) => buildDownload(`"${artifact.url}"`, artifact.path)),
    `printf '%s\\n' ${files.map((artifact) => `"${artifact.sha256}  ${artifact.path}"`).join(" ")} | sha256sum -c -`,
    `dpkg -i ${files.map((artifact) => artifact.path).join(" ")} || apt-get -o Acquire::Retries=3 install -y -f --no-install-recommends`,
    "rm -rf /tmp/lando-imap",
  ].join(" && ");
};

/** Shell that installs pinned bookworm uw-imap debs on a trixie image. */
export const phpImapLibcClientInstallCommand = (): string =>
  `arch=$(dpkg --print-architecture) && case "$arch" in amd64) ${installFor("amd64")} ;; arm64) ${installFor("arm64")} ;; *) echo "Unsupported architecture $arch for the PHP imap extension on Debian trixie. Supported: amd64, arm64." >&2; exit 1 ;; esac`;
