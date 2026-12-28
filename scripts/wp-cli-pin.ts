import { Schema } from "effect";

export const WP_CLI_PIN_PATH = "plugins/service-lando/src/services/php-wp-cli.ts";
export const wpCliPharUrl = (version: string): string =>
  `https://github.com/wp-cli/wp-cli/releases/download/v${version}/wp-cli-${version}.phar`;

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
export const isStableWpCliVersion = (version: string): boolean => versionPattern.test(version);

export class WpCliUpdateError extends Error {
  override readonly name = "WpCliUpdateError";
}

const WpCliPin = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(versionPattern)),
  sha256: Schema.String.check(Schema.isPattern(sha256Pattern)),
  url: Schema.String,
});
export type WpCliPin = typeof WpCliPin.Type;

const pinBlockPattern =
  /export const PHP_WP_CLI = \{\n {2}version: "([^"]+)",\n {2}sha256: "([^"]+)",\n {2}url: "([^"]+)",\n\} as const;/u;

export const parseWpCliPin = (source: string): WpCliPin => {
  const match = pinBlockPattern.exec(source);
  if (match === null) throw new WpCliUpdateError("php-wp-cli.ts has no recognizable PHP_WP_CLI pin block.");
  const pin = Schema.decodeUnknownSync(WpCliPin)({
    version: match[1],
    sha256: match[2],
    url: match[3],
  });
  if (pin.url !== wpCliPharUrl(pin.version)) {
    throw new WpCliUpdateError(`WP-CLI pin URL ${pin.url} is not the official PHAR URL for ${pin.version}.`);
  }
  return pin;
};

export const readWpCliPin = async (path: string): Promise<WpCliPin> =>
  parseWpCliPin(await Bun.file(path).text());

/** Rewrites only the pin block, leaving the rest of the reviewed source untouched. */
export const renderWpCliPin = (source: string, pin: WpCliPin): string => {
  parseWpCliPin(source);
  if (
    pin.url !== wpCliPharUrl(pin.version) ||
    !isStableWpCliVersion(pin.version) ||
    !sha256Pattern.test(pin.sha256)
  ) {
    throw new WpCliUpdateError(`Refusing to write an inconsistent WP-CLI pin for ${pin.version}.`);
  }
  return source.replace(
    pinBlockPattern,
    [
      "export const PHP_WP_CLI = {",
      `  version: "${pin.version}",`,
      `  sha256: "${pin.sha256}",`,
      `  url: "${pin.url}",`,
      "} as const;",
    ].join("\n"),
  );
};

// Bun ignores unrecognized range tokens, so check every alternative before evaluating
// the subset whose Composer and semver meanings agree on stable PHP versions.
const phpConstraint =
  /^(?:\*|[1-9]\d*(?:\.(?:0|[1-9]\d*))?\.\*|(?:\^|>=|<)[1-9]\d*\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?|(?:~|=|>|<=)?[1-9]\d*\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u;
export const phpSatisfiesRange = (phpLine: string, range: string): boolean => {
  const alternatives = range.split("||").map((part) => part.trim().split(/(?:\s*,\s*|\s+)/u));
  if (alternatives.some((parts) => parts.some((part) => !phpConstraint.test(part)))) {
    throw new WpCliUpdateError(`Unrecognized WP-CLI PHP requirement: ${range}`);
  }
  return alternatives.some((parts) => parts.every((part) => Bun.semver.satisfies(`${phpLine}.0`, part)));
};

export const reportWpCliUpdate = (baseline: WpCliPin, candidate: WpCliPin): string => {
  const lines = ["# WP-CLI pin update", ""];
  if (Bun.deepEquals(baseline, candidate)) {
    lines.push(`WP-CLI ${candidate.version} is unchanged; the pinned PHAR was re-verified.`);
  } else {
    const major = (version: string) => version.split(".")[0];
    lines.push(
      `- WP-CLI: ${baseline.version} -> ${candidate.version}${major(baseline.version) === major(candidate.version) ? "" : " (major version change; review upstream breaking changes)"}`,
      `- PHAR: ${candidate.url}`,
      `- SHA-256: \`${candidate.sha256}\` (matches the GitHub release asset digest)`,
      "- Verified the release commit's `composer.json` admits every supported PHP version.",
      "- Linux amd64 and arm64 must pass Lando's PHP build step and a fresh WordPress download, checksum and config check before publication.",
      `- Release notes: https://github.com/wp-cli/wp-cli/releases/tag/v${candidate.version}`,
      `- Release comparison: https://github.com/wp-cli/wp-cli/compare/v${baseline.version}...v${candidate.version}`,
    );
  }
  lines.push("");
  return lines.join("\n");
};
