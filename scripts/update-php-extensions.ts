#!/usr/bin/env bun
import { resolve } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import {
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
} from "../plugins/service-lando/src/services/default-images.ts";
import {
  PHP_EXTENSION_NAMES,
  type PhpExtensionName,
} from "../plugins/service-lando/src/services/php-extension-catalog.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";
import {
  PeclReleaseError,
  type PhpRange,
  type ReleaseFetch,
  compareReleases,
  makeTarballDownloader,
  parsePhpRange,
  readPackageXml,
  releaseFetch,
  supportsPhp,
  verifyPin,
  xmlTexts,
} from "./pecl-release.ts";
import {
  PECL_RELEASE_VERSION,
  PHP_EXTENSION_PINS_PATH,
  type PhpExtensionPin,
  type PhpExtensionPins,
  needsPeclRelease,
  peclTarballUrl,
  phpExtensionPinIdentity,
  pinFor,
  readPhpExtensionPins,
} from "./php-extension-pins.ts";

/** Enough to walk past a branch of releases that dropped an old PHP version. */
const CANDIDATE_LIMIT = 40;

/** Stable releases, newest first. PECL records stability itself: igbinary 3.2.17RC1 is stable. */
const stableReleases = async (request: ReleaseFetch, name: string): Promise<readonly string[]> => {
  const url = `https://pecl.php.net/rest/r/${name}/allreleases.xml`;
  const response = await request(url, { redirect: "error" });
  if (!response.ok) throw new PeclReleaseError(`${url}: HTTP ${response.status}`);
  const texts = xmlTexts(await response.text(), ["a/r/v", "a/r/s"]);
  const states = texts.get("a/r/s") ?? [];
  return (texts.get("a/r/v") ?? [])
    .filter((version, index) => states[index] === "stable" && PECL_RELEASE_VERSION.test(version))
    .sort((left, right) => compareReleases(right, left));
};

type Release = Omit<PhpExtensionPin, "php">;
type Candidate = Release & { readonly range: PhpRange };

export const refreshPhpExtensionPins = async (
  previous: PhpExtensionPins,
  options: {
    readonly request?: ReleaseFetch;
    readonly baseline?: PhpExtensionPins;
    readonly warn?: (message: string) => void;
  } = {},
): Promise<PhpExtensionPins> => {
  const {
    request = releaseFetch,
    baseline,
    warn = (message) => process.stderr.write(`${message}\n`),
  } = options;
  const download = makeTarballDownloader(request);
  for (const pins of [...(baseline === undefined ? [] : [baseline]), previous]) {
    for (const [name, releases] of Object.entries(pins.extensions)) {
      for (const pin of releases) await verifyPin(download, `${name} ${pin.version}`, pin);
    }
  }

  const candidates = new Map<string, Promise<Candidate | undefined>>();
  const readCandidate = async (name: PhpExtensionName, version: string): Promise<Candidate | undefined> => {
    const url = peclTarballUrl(name, version);
    try {
      const { bytes, sha256 } = await download(url);
      return { version, sha256, url, range: parsePhpRange(await readPackageXml(bytes)) };
    } catch (cause) {
      // A broken candidate must not block verifying and keeping the committed pins.
      warn(`Skipped ${name} candidate ${url}: ${causeMessage(cause)}`);
      return undefined;
    }
  };

  /** The newest compatible release above what the PHP version has now and what a review ruled out. */
  const newerRelease = async (
    name: PhpExtensionName,
    php: SupportedPhpVersion,
    versions: ReadonlyArray<string>,
  ): Promise<Release | undefined> => {
    const floors = [pinFor(previous, name, php)?.version, previous.broken[name]?.[php]];
    for (const version of versions) {
      if (floors.some((floor) => floor !== undefined && compareReleases(version, floor) <= 0))
        return undefined;
      const key = `${name} ${version}`;
      const candidate = candidates.get(key) ?? readCandidate(name, version);
      candidates.set(key, candidate);
      const release = await candidate;
      if (release !== undefined && supportsPhp(release.range, php)) return release;
    }
    return undefined;
  };

  let listsRead = 0;
  let listFailure: unknown;
  /** One extension whose release list cannot be read keeps its pins and does not hold back the others. */
  const releaseVersions = async (name: PhpExtensionName): Promise<ReadonlyArray<string>> => {
    try {
      const versions = await stableReleases(request, name);
      listsRead += 1;
      return versions.slice(0, CANDIDATE_LIMIT);
    } catch (cause) {
      listFailure = cause;
      warn(`Kept the current ${name} pins: ${causeMessage(cause)}`);
      return [];
    }
  };

  const extensions: Record<string, ReadonlyArray<PhpExtensionPin>> = {};
  for (const name of PHP_EXTENSION_NAMES) {
    const lines = SUPPORTED_PHP_VERSIONS.filter((php) => needsPeclRelease(name, php));
    if (lines.length === 0) continue;
    const versions = await releaseVersions(name);
    const byIdentity = new Map<string, Release & { php: string[] }>();
    for (const php of lines) {
      const release = (await newerRelease(name, php, versions)) ?? pinFor(previous, name, php);
      if (release === undefined) continue;
      const identity = phpExtensionPinIdentity(release);
      const shared = byIdentity.get(identity) ?? {
        version: release.version,
        sha256: release.sha256,
        url: release.url,
        ...(release.stripRoot === true ? { stripRoot: true as const } : {}),
        ...(release.comment === undefined ? {} : { comment: release.comment }),
        php: [],
      };
      shared.php.push(php);
      byIdentity.set(identity, shared);
    }
    if (byIdentity.size === 0) continue;
    extensions[name] = [...byIdentity.values()].sort((left, right) =>
      compareReleases(right.version, left.version),
    );
  }
  if (listsRead === 0) throw listFailure;
  return { schemaVersion: 1, extensions, broken: previous.broken };
};

if (import.meta.main) {
  const [baselinePath, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new TypeError("Usage: bun run update:php-extensions [baseline-pins]");
  const path = resolve(import.meta.dirname, "..", PHP_EXTENSION_PINS_PATH);
  const previous = await readPhpExtensionPins(path);
  const candidate = await refreshPhpExtensionPins(
    previous,
    baselinePath === undefined ? {} : { baseline: await readPhpExtensionPins(baselinePath) },
  );
  if (Bun.deepEquals(previous, candidate)) {
    process.stdout.write("Verified all PHP extension pins; no changes.\n");
  } else {
    await writeFormattedOutput(path, `${JSON.stringify(candidate, null, 2)}\n`);
    process.stdout.write(`Verified current PHP extension pins and updated ${PHP_EXTENSION_PINS_PATH}.\n`);
  }
}
