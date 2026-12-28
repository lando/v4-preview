#!/usr/bin/env bun
import { resolve } from "node:path";
import { Schema } from "effect";
import { SUPPORTED_PHP_VERSIONS } from "../plugins/service-lando/src/services/default-images.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";
import { githubRepository, resolveGitHubReleaseCommit, scanGitHubReleases } from "./github-releases.ts";
import { type ReleaseFetch, makeTarballDownloader, releaseFetch, verifyPin } from "./pecl-release.ts";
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

const Releases = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    assets: Schema.Array(
      Schema.Struct({ name: Schema.String, digest: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
    ),
  }),
);
const Composer = Schema.Struct({
  name: Schema.String,
  require: Schema.Struct({ php: Schema.String }),
});
type GitHubRepository = ReturnType<typeof githubRepository>;

const discoverStableRelease = async (github: GitHubRepository) => {
  const { releases, full } = await scanGitHubReleases(github, Schema.decodeUnknownSync(Releases));
  const newest = releases
    .flatMap(({ tag_name, draft, prerelease, assets }) => {
      const version = tag_name.slice(1);
      return tag_name.startsWith("v") && !draft && !prerelease && isStableWpCliVersion(version)
        ? [{ version, assets }]
        : [];
    })
    .sort((a, b) => Bun.semver.order(b.version, a.version))[0];
  return { newest, full };
};

const verifyPhpCompatibility = async (github: GitHubRepository, version: string) => {
  const commit = await resolveGitHubReleaseCommit(github, `v${version}`, WpCliUpdateError);
  const response = await github(`contents/composer.json?ref=${commit}`, "application/vnd.github.raw+json");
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

interface UpdateOptions {
  readonly request?: ReleaseFetch;
  readonly baseline?: WpCliPin;
  readonly token?: string | undefined;
  readonly warn?: (message: string) => void;
}

export const refreshWpCliPin = async (previous: WpCliPin, options: UpdateOptions = {}): Promise<WpCliPin> => {
  const {
    request = releaseFetch,
    baseline,
    warn = (message) => process.stderr.write(`${message}\n`),
  } = options;
  const token = "token" in options ? options.token : process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  // The release downloads may redirect to GitHub storage, without an API token.
  const download = makeTarballDownloader(request);
  const github = githubRepository({ repository: "wp-cli/wp-cli", request, Failure: WpCliUpdateError, token });

  for (const pin of [baseline, previous]) {
    if (pin !== undefined) await verifyPin(download, "Current WP-CLI", pin);
  }

  const current =
    baseline !== undefined && Bun.semver.order(baseline.version, previous.version) > 0 ? baseline : previous;
  const { newest, full } = await discoverStableRelease(github);
  if (full && (newest === undefined || Bun.semver.order(newest.version, current.version) < 0)) {
    throw new WpCliUpdateError(
      `Bounded WP-CLI release search found no stable release at or above ${current.version}.`,
    );
  }
  if (newest === undefined) throw new WpCliUpdateError("No stable WP-CLI release found.");
  const { version, assets } = newest;
  if (Bun.semver.order(version, current.version) < 0) {
    warn(`Newest stable WP-CLI ${version} is older than the pinned ${current.version}; keeping the pin.`);
    await verifyPhpCompatibility(github, current.version);
    return current;
  }

  const [asset, duplicate] = assets.filter(({ name }) => name === `wp-cli-${version}.phar`);
  const expected = asset?.digest;
  if (duplicate !== undefined || !expected || !/^sha256:[a-f0-9]{64}$/u.test(expected)) {
    throw new WpCliUpdateError(
      `WP-CLI ${version} latest release lacks a unique PHAR with a published SHA-256 digest.`,
    );
  }
  const url = wpCliPharUrl(version);
  const { bytes, sha256 } = await download(url);
  const stub = new TextDecoder().decode(bytes.slice(0, 4096));
  if (!stub.startsWith("#!/usr/bin/env php\n") || !stub.includes("__HALT_COMPILER();")) {
    throw new WpCliUpdateError(`${url}: downloaded artifact is not a PHP PHAR (unexpected archive stub).`);
  }
  if (`sha256:${sha256}` !== expected) {
    throw new WpCliUpdateError(
      `WP-CLI ${version} PHAR SHA-256 mismatch: expected ${expected}, downloaded sha256:${sha256}.`,
    );
  }
  await verifyPhpCompatibility(github, version);
  return { version, sha256, url };
};

export const updateWpCliPin = async (path: string, options?: UpdateOptions) => {
  const source = await Bun.file(path).text();
  const previous = parseWpCliPin(source);
  const candidate = await refreshWpCliPin(previous, options);
  const changed = !Bun.deepEquals(previous, candidate);
  if (changed) await writeFormattedOutput(path, renderWpCliPin(source, candidate));
  return { changed, candidate };
};

if (import.meta.main) {
  const [baselinePath, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new TypeError("Usage: bun run update:wp-cli [baseline-pin-source]");
  const path = resolve(import.meta.dirname, "..", WP_CLI_PIN_PATH);
  const { changed, candidate } = await updateWpCliPin(
    path,
    baselinePath === undefined ? {} : { baseline: await readWpCliPin(baselinePath) },
  );
  process.stdout.write(
    changed
      ? `Verified current WP-CLI pin and updated ${WP_CLI_PIN_PATH} to ${candidate.version}.\n`
      : `Verified WP-CLI ${candidate.version} pin; no changes.\n`,
  );
}
