import { Schema } from "effect";
import { PeclReleaseError, type PhpRange, compareReleases, parsePhpRange } from "./pecl-release.ts";

export const XDEBUG_PINS_PATH = "plugins/service-lando/src/services/php-xdebug-pins.json";
export const xdebugTarballUrl = (version: string): string => `https://xdebug.org/files/xdebug-${version}.tgz`;

const releasePattern = /^3\.\d+\.\d+(?:(?:alpha|beta|RC)\d+)?$/iu;
const phpVersionPattern = /^\d+\.\d+\.\d+$/u;
export const isStableXdebug = (version: string): boolean => /^\d+\.\d+\.\d+$/u.test(version);

const XdebugPin = Schema.Struct({
  phpMax: Schema.String.check(Schema.isPattern(phpVersionPattern)),
  phpMin: Schema.String.check(Schema.isPattern(phpVersionPattern)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  url: Schema.String,
  version: Schema.String.check(Schema.isPattern(releasePattern)),
});
export type XdebugPin = typeof XdebugPin.Type;

export const XdebugPins = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  releases: Schema.Record(Schema.String.check(Schema.isPattern(/^\d+\.\d+$/u)), XdebugPin),
});
export type XdebugPins = typeof XdebugPins.Type;

export const readXdebugPins = async (path: string): Promise<XdebugPins> =>
  Schema.decodeUnknownSync(XdebugPins)(await Bun.file(path).json());

export const newestXdebugFirst = (tags: readonly string[]): string[] =>
  [...new Set(tags.filter((tag) => releasePattern.test(tag)))].sort((a, b) => compareReleases(b, a));

/** Every Xdebug release names both ends of its PHP range, so a missing maximum is a broken package. */
export const parseXdebugPhpRange = (xml: string): Required<PhpRange> => {
  const { phpMin, phpMax } = parsePhpRange(xml);
  if (phpMax === undefined) {
    throw new PeclReleaseError("package.xml has no valid dependencies/required/php min and max range.");
  }
  return { phpMin, phpMax };
};

export const changedXdebugPins = (baseline: XdebugPins, candidate: XdebugPins) =>
  Object.keys(candidate.releases)
    .sort()
    .flatMap((php) => {
      const before = baseline.releases[php];
      const after = candidate.releases[php];
      return after === undefined || Bun.deepEquals(before, after) ? [] : [{ php, before, after }];
    });
