import { causeMessage } from "@lando/sdk/errors";
import { SaxesParser } from "saxes";

export class PeclReleaseError extends Error {
  override readonly name = "PeclReleaseError";
}

export type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Scripts own their HTTP egress; the shipped runtime uses @lando/http-client.
export const releaseFetch: ReleaseFetch = (url, init) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });

// xdebug.org returns malformed responses when Bun reuses the connection.
const tarballRequest = { keepalive: false } satisfies RequestInit;

export interface ReleaseTarball {
  readonly bytes: ArrayBuffer;
  readonly sha256: string;
}

/** Downloads each tarball once per run. */
export const makeTarballDownloader = (request: ReleaseFetch) => {
  const assets = new Map<string, ReleaseTarball>();
  return async (url: string): Promise<ReleaseTarball> => {
    const cached = assets.get(url);
    if (cached !== undefined) return cached;
    const response = await request(url, tarballRequest);
    if (!response.ok) throw new PeclReleaseError(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const asset = { bytes, sha256: Bun.CryptoHasher.hash("sha256", bytes, "hex") };
    assets.set(url, asset);
    return asset;
  };
};

type Download = ReturnType<typeof makeTarballDownloader>;

/** Fails when a committed pin no longer downloads as the bytes a review accepted. */
export const verifyPin = async (
  download: Download,
  label: string,
  pin: { readonly url: string; readonly sha256: string },
): Promise<void> => {
  try {
    const { sha256 } = await download(pin.url);
    if (sha256 !== pin.sha256) {
      throw new PeclReleaseError(`SHA-256 mismatch: expected ${pin.sha256}, got ${sha256}`);
    }
  } catch (cause) {
    throw new PeclReleaseError(`${label} pin ${pin.url}: ${causeMessage(cause)}`, { cause });
  }
};

export const readPackageXml = async (bytes: ArrayBuffer): Promise<string> => {
  const xml = (await new Bun.Archive(bytes).files("package.xml")).get("package.xml");
  if (xml === undefined) throw new PeclReleaseError("Missing package.xml");
  return xml.text();
};

// Turn PECL's 3.x.yRC10 spelling into semver's 3.x.y-rc.10 for precedence.
const semver = (version: string): string => version.toLowerCase().replace(/(alpha|beta|rc)(\d+)$/u, "-$1.$2");

export const compareReleases = (left: string, right: string): number =>
  Bun.semver.order(semver(left), semver(right));

/** Trimmed text of every element at `path`, a `/`-joined list of local names from the root. */
export const xmlTexts = (
  xml: string,
  paths: ReadonlyArray<string>,
): ReadonlyMap<string, readonly string[]> => {
  const parser = new SaxesParser({ xmlns: true });
  const found = new Map<string, string[]>(paths.map((path) => [path, []]));
  const open: string[] = [];
  let text = "";
  const collect = (chunk: string) => {
    text += chunk;
  };
  parser.on("opentag", (tag) => {
    open.push(tag.local);
    text = "";
  });
  parser.on("closetag", () => {
    found.get(open.join("/"))?.push(text.trim());
    open.pop();
    text = "";
  });
  parser.on("text", collect);
  parser.on("cdata", collect);
  parser.write(xml).close();
  return found;
};

export interface PhpRange {
  readonly phpMin: string;
  readonly phpMax?: string;
}

const phpVersionPattern = /^\d+\.\d+(?:\.\d+)?(?:-dev)?$/u;
const PHP_MIN = "package/dependencies/required/php/min";
const PHP_MAX = "package/dependencies/required/php/max";

/** The PHP versions a release's own package.xml claims. PECL makes the upper bound optional. */
export const parsePhpRange = (xml: string): PhpRange => {
  const texts = xmlTexts(xml, [PHP_MIN, PHP_MAX]);
  const phpMin = texts.get(PHP_MIN)?.[0] ?? "";
  const phpMax = texts.get(PHP_MAX)?.[0];
  if (
    !phpVersionPattern.test(phpMin) ||
    (phpMax !== undefined && (!phpVersionPattern.test(phpMax) || Bun.semver.order(phpMin, phpMax) > 0))
  ) {
    throw new PeclReleaseError("package.xml has no valid dependencies/required/php range.");
  }
  return { phpMin, ...(phpMax === undefined ? {} : { phpMax }) };
};

export const supportsPhp = ({ phpMin, phpMax }: PhpRange, line: string): boolean => {
  const version = `${line}.0`;
  return (
    Bun.semver.order(phpMin, version) <= 0 && (phpMax === undefined || Bun.semver.order(version, phpMax) <= 0)
  );
};
