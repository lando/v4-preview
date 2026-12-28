#!/usr/bin/env bun
import { resolve } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import { Schema } from "effect";
import { SUPPORTED_PHP_VERSIONS } from "../plugins/service-lando/src/services/default-images.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";
import { githubRepository, scanGitHubReleases } from "./github-releases.ts";
import {
  PeclReleaseError,
  type ReleaseFetch,
  makeTarballDownloader,
  readPackageXml,
  releaseFetch,
  supportsPhp,
  verifyPin,
} from "./pecl-release.ts";
import {
  XDEBUG_PINS_PATH,
  type XdebugPin,
  type XdebugPins,
  isStableXdebug,
  newestXdebugFirst,
  parseXdebugPhpRange,
  readXdebugPins,
  xdebugTarballUrl,
} from "./xdebug-pins.ts";

const DOWNLOAD_LIMIT = 12;
const decodeReleases = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ tag_name: Schema.String })));

export const refreshXdebugPins = async (
  previous: XdebugPins,
  options: {
    readonly request?: ReleaseFetch;
    readonly baseline?: XdebugPins;
    readonly warn?: (message: string) => void;
  } = {},
): Promise<XdebugPins> => {
  const {
    request = releaseFetch,
    baseline,
    warn = (message) => process.stderr.write(`${message}\n`),
  } = options;
  const download = makeTarballDownloader(request);
  const currentPins = [...Object.entries(baseline?.releases ?? {}), ...Object.entries(previous.releases)];
  for (const [php, pin] of currentPins) await verifyPin(download, `PHP ${php}`, pin);

  const github = githubRepository({
    repository: "xdebug/xdebug",
    request,
    Failure: PeclReleaseError,
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  });
  const { releases } = await scanGitHubReleases(github, decodeReleases);
  const tags = newestXdebugFirst(releases.map((release) => release.tag_name));
  // One bounded scan of the newest releases. Also consider verified current pins
  // outside that window so history limits cannot replace a proven stable pin with an alpha.
  const versions = newestXdebugFirst([
    ...tags.slice(0, DOWNLOAD_LIMIT),
    ...currentPins.map(([, pin]) => pin.version),
  ]);
  const picks = new Map<string, XdebugPin>();
  const phpLines = [...SUPPORTED_PHP_VERSIONS].sort();
  for (const version of versions) {
    const url = xdebugTarballUrl(version);
    try {
      const { bytes, sha256 } = await download(url);
      const pin = { ...parseXdebugPhpRange(await readPackageXml(bytes)), sha256, url, version };
      for (const php of phpLines) {
        const prior = picks.get(php);
        if (
          (prior === undefined || (!isStableXdebug(prior.version) && isStableXdebug(version))) &&
          supportsPhp(pin, php)
        ) {
          picks.set(php, pin);
        }
      }
    } catch (cause) {
      // A broken candidate must not block verifying and keeping the committed pins.
      warn(`Skipped Xdebug candidate ${url}: ${causeMessage(cause)}`);
      continue;
    }
    if (phpLines.every((php) => isStableXdebug(picks.get(php)?.version ?? ""))) break;
  }

  return {
    schemaVersion: 1,
    releases: Object.fromEntries(
      phpLines.map((php) => {
        const pin = picks.get(php);
        if (pin === undefined)
          throw new PeclReleaseError(
            `No compatible Xdebug release found for PHP ${php} in the bounded release search.`,
          );
        return [php, pin];
      }),
    ),
  };
};

if (import.meta.main) {
  const [baselinePath, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new TypeError("Usage: bun run update:xdebug [baseline-pins]");
  const path = resolve(import.meta.dirname, "..", XDEBUG_PINS_PATH);
  const previous = await readXdebugPins(path);
  const candidate = await refreshXdebugPins(
    previous,
    baselinePath === undefined ? {} : { baseline: await readXdebugPins(baselinePath) },
  );
  if (Bun.deepEquals(previous, candidate)) {
    process.stdout.write("Verified all Xdebug pins; no changes.\n");
  } else {
    await writeFormattedOutput(path, `${JSON.stringify(candidate, null, 2)}\n`);
    process.stdout.write(`Verified current Xdebug pins and updated ${XDEBUG_PINS_PATH}.\n`);
  }
}
