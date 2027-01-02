import { buildDownload } from "./_build-download.ts";

/**
 * Debian trixie dropped `libc-client2007e-dev`, which PHP's imap extension links against, so trixie
 * images install bookworm's last build of it from a snapshot. apt resolves what it depends on from
 * the image's own sources.
 *
 * The pins get no security updates on their own. To move them, pick a timestamp from
 * https://snapshot.debian.org/, take each file's version and SHA-256 from `pool/main/u/uw-imap` there
 * for both architectures, and run `bun run scripts/check-php-extensions-build.ts 8.3-trixie:imap`.
 */
const SNAPSHOT = "20260101T000000Z";

export const PHP_IMAP_LIBC_CLIENT_PINS = {
  snapshot: SNAPSHOT,
  amd64: {
    version: "2007f~dfsg-7+b2",
    sha256: {
      mlock: "84910cef9e203488b040c99ef9c84a96653acff87d05492b23b738cde3d6e4b6",
      "libc-client2007e": "46bd59ac3b824f0e31d313d395b076b6072cb03747b9db377e2f4b452fc148be",
      "libc-client2007e-dev": "d02d4da9af469b33fc86db103997108e5de4f41ac9234be30294328dae07c49a",
    },
  },
  arm64: {
    version: "2007f~dfsg-7+b1",
    sha256: {
      mlock: "2963eca9058e88d520b43fbea94bcfab5f774f76cdc1f5b990b27a7c538a338b",
      "libc-client2007e": "31740e4aee1d841a0bb4a55f501c20369bde6df27c785a401bb7136b92bef8bd",
      "libc-client2007e-dev": "93ff2e696dc88202e217aa9bfc078b95d306b5b81e3026b3018b697d1be7336d",
    },
  },
} as const;

const PACKAGES = ["mlock", "libc-client2007e", "libc-client2007e-dev"] as const;

export const PHP_IMAP_LIBC_CLIENT_DIRECTORY = "/tmp/lando-imap";

const debPath = (name: (typeof PACKAGES)[number]): string => `${PHP_IMAP_LIBC_CLIENT_DIRECTORY}/${name}.deb`;

/** What to install in place of `libc-client2007e-dev`. */
export const PHP_IMAP_LIBC_CLIENT_DEBS: ReadonlyArray<string> = PACKAGES.map(debPath);

const downloadFor = (arch: "amd64" | "arm64"): string => {
  const { version, sha256 } = PHP_IMAP_LIBC_CLIENT_PINS[arch];
  return [
    ...PACKAGES.map((name) =>
      buildDownload(
        `"https://snapshot.debian.org/archive/debian/${SNAPSHOT}/pool/main/u/uw-imap/${name}_${version}_${arch}.deb"`,
        debPath(name),
      ),
    ),
    `printf '%s\\n' ${PACKAGES.map((name) => `"${sha256[name]}  ${debPath(name)}"`).join(" ")} | sha256sum -c -`,
  ].join(" && ");
};

/** Shell that downloads the files for the image's architecture and checks them. */
export const PHP_IMAP_LIBC_CLIENT_DOWNLOAD = `mkdir -p ${PHP_IMAP_LIBC_CLIENT_DIRECTORY} && arch=$(dpkg --print-architecture) && case "$arch" in amd64) ${downloadFor("amd64")} ;; arm64) ${downloadFor("arm64")} ;; *) echo "Unsupported architecture $arch for the PHP imap extension on Debian trixie. Supported: amd64, arm64." >&2; exit 1 ;; esac`;
