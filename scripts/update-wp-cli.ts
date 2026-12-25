#!/usr/bin/env bun
import { resolve } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import { Schema } from "effect";
import { SUPPORTED_PHP_VERSIONS } from "../plugins/service-lando/src/services/default-images.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";
import {
  WP_CLI_PIN_PATH,
  type WpCliPin,
  WpCliUpdateError,
  isStableWpCliVersion,
  parseWpCliPin,
  phpSatisfiesRange,
  readWpCliPin,
  renderWpCliPin,
  wpCliPharUrl,
} from "./wp-cli-pin.ts";

const RELEASES_URL = "https://api.github.com/repos/wp-cli/wp-cli/releases";
const RELEASE_PAGES = 3;
const PAGE_SIZE = 30;
const Releases = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    assets: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
);
const Composer = Schema.Struct({
  name: Schema.String,
  require: Schema.Struct({ php: Schema.String }),
});

export type WpCliFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Scripts own their HTTP egress; the shipped runtime uses @lando/http-client.
const wpCliFetch: WpCliFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });

const githubHeaders = (token: string | undefined, accept: string): Headers => {
  const headers = new Headers({ Accept: accept });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
};

const discoverStableVersions = async (request: WpCliFetch, token: string | undefined): Promise<string[]> => {
  const versions: { version: string; assetNames: ReadonlySet<string> }[] = [];
  for (let page = 1; page <= RELEASE_PAGES; page += 1) {
    const url = `${RELEASES_URL}?per_page=${PAGE_SIZE}&page=${page}`;
    const response = await request(url, {
      headers: githubHeaders(token, "application/vnd.github+json"),
      redirect: "error",
    });
    if (!response.ok) throw new WpCliUpdateError(`${url}: HTTP ${response.status}`);
    const releases = Schema.decodeUnknownSync(Releases)(await response.json());
    for (const release of releases) {
      const version = release.tag_name.replace(/^v/u, "");
      if (release.draft || release.prerelease || !isStableWpCliVersion(version)) continue;
      versions.push({ version, assetNames: new Set(release.assets.map((asset) => asset.name)) });
    }
    if (releases.length < PAGE_SIZE) break;
  }
  versions.sort((a, b) => Bun.semver.order(b.version, a.version));
  const newest = versions[0];
  // Older releases predate the published checksum asset; only the candidate
  // must carry its PHAR and checksum. Skipping a newest release that lacks
  // them would silently pin an older release, so fail instead.
  if (
    newest !== undefined &&
    (!newest.assetNames.has(`wp-cli-${newest.version}.phar`) ||
      !newest.assetNames.has(`wp-cli-${newest.version}.phar.sha256`))
  ) {
    throw new WpCliUpdateError(
      `WP-CLI ${newest.version} release is missing its PHAR or published SHA-256 asset.`,
    );
  }
  return versions.map(({ version }) => version);
};

const downloadPhar = async (request: WpCliFetch, version: string) => {
  const url = wpCliPharUrl(version);
  const response = await request(url);
  if (!response.ok) throw new WpCliUpdateError(`${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const stub = new TextDecoder().decode(bytes.slice(0, 64));
  if (!stub.startsWith("#!/usr/bin/env php")) {
    throw new WpCliUpdateError(`${url}: downloaded artifact is not a PHP PHAR (missing php shebang).`);
  }
  return { url, sha256: Bun.CryptoHasher.hash("sha256", bytes, "hex") };
};

const verifyUpstreamChecksum = async (request: WpCliFetch, version: string, sha256: string) => {
  const url = `${wpCliPharUrl(version)}.sha256`;
  const response = await request(url);
  if (!response.ok) throw new WpCliUpdateError(`${url}: HTTP ${response.status}`);
  const published = /^([a-f0-9]{64})(?:\s.*)?$/u.exec((await response.text()).trim())?.[1];
  if (published === undefined) {
    throw new WpCliUpdateError(`${url}: published SHA-256 asset is not a bare hex digest.`);
  }
  if (published !== sha256) {
    throw new WpCliUpdateError(
      `WP-CLI ${version} PHAR SHA-256 mismatch: upstream publishes ${published}, downloaded ${sha256}.`,
    );
  }
};

const verifyPhpCompatibility = async (request: WpCliFetch, token: string | undefined, version: string) => {
  const url = `https://api.github.com/repos/wp-cli/wp-cli/contents/composer.json?ref=v${version}`;
  const response = await request(url, {
    headers: githubHeaders(token, "application/vnd.github.raw+json"),
    redirect: "error",
  });
  if (!response.ok) throw new WpCliUpdateError(`${url}: HTTP ${response.status}`);
  const composer = Schema.decodeUnknownSync(Composer)(await response.json());
  if (composer.name !== "wp-cli/wp-cli") {
    throw new WpCliUpdateError(`WP-CLI ${version} composer.json names ${composer.name}, not wp-cli/wp-cli.`);
  }
  const unsupported = SUPPORTED_PHP_VERSIONS.filter((php) => !phpSatisfiesRange(php, composer.require.php));
  if (unsupported.length > 0) {
    throw new WpCliUpdateError(
      `WP-CLI ${version} requires PHP ${composer.require.php}, which excludes supported PHP ${unsupported.join(", ")}.`,
    );
  }
};

export const refreshWpCliPin = async (
  previous: WpCliPin,
  options: {
    readonly request?: WpCliFetch;
    readonly baseline?: WpCliPin;
    readonly token?: string | undefined;
    readonly warn?: (message: string) => void;
  } = {},
): Promise<WpCliPin> => {
  const {
    request = wpCliFetch,
    baseline,
    token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined,
    warn = (message) => process.stderr.write(`${message}\n`),
  } = options;

  // One download per version, however many pins name it (the xdebug pattern):
  // baseline, committed pin, and candidate often coincide.
  const phars = new Map<string, Awaited<ReturnType<typeof downloadPhar>>>();
  const downloadOnce = async (version: string) => {
    const cached = phars.get(version);
    if (cached !== undefined) return cached;
    const phar = await downloadPhar(request, version);
    phars.set(version, phar);
    return phar;
  };

  // The committed pin (and the main-branch baseline, when reconciling a rolling
  // branch) must still verify before any candidate is considered.
  for (const pin of [baseline, previous]) {
    if (pin === undefined) continue;
    try {
      const { sha256 } = await downloadOnce(pin.version);
      if (sha256 !== pin.sha256) {
        throw new WpCliUpdateError(`SHA-256 mismatch: expected ${pin.sha256}, got ${sha256}`);
      }
    } catch (cause) {
      throw new WpCliUpdateError(`Current WP-CLI pin ${pin.url}: ${causeMessage(cause)}`, { cause });
    }
  }

  const [newest] = await discoverStableVersions(request, token);
  if (newest === undefined) {
    throw new WpCliUpdateError("No stable WP-CLI release found in the bounded release search.");
  }
  if (Bun.semver.order(newest, previous.version) < 0) {
    warn(`Newest stable WP-CLI ${newest} is older than the pinned ${previous.version}; keeping the pin.`);
    await verifyPhpCompatibility(request, token, previous.version);
    return previous;
  }

  const { url, sha256 } = await downloadOnce(newest);
  await verifyUpstreamChecksum(request, newest, sha256);
  await verifyPhpCompatibility(request, token, newest);
  return { version: newest, sha256, url };
};

if (import.meta.main) {
  const [baselinePath, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new TypeError("Usage: bun run update:wp-cli [baseline-pin-source]");
  const path = resolve(import.meta.dirname, "..", WP_CLI_PIN_PATH);
  const source = await Bun.file(path).text();
  const previous = parseWpCliPin(source);
  const candidate = await refreshWpCliPin(
    previous,
    baselinePath === undefined ? {} : { baseline: await readWpCliPin(baselinePath) },
  );
  if (Bun.deepEquals(previous, candidate)) {
    process.stdout.write(`Verified WP-CLI ${previous.version} pin; no changes.\n`);
  } else {
    await writeFormattedOutput(path, renderWpCliPin(source, candidate));
    process.stdout.write(
      `Verified current WP-CLI pin and updated ${WP_CLI_PIN_PATH} to ${candidate.version}.\n`,
    );
  }
}
