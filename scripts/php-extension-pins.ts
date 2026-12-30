import { Schema } from "effect";
import type { SupportedPhpVersion } from "../plugins/service-lando/src/services/default-images.ts";
import {
  PHP_EXTENSION_NAMES,
  PHP_EXTENSION_RECIPES,
  type PhpExtensionName,
  phpLoadedExtensions,
} from "../plugins/service-lando/src/services/php-extension-catalog.ts";

export const PHP_EXTENSION_PINS_PATH = "plugins/service-lando/src/services/php-extension-pins.json";

export const peclTarballUrl = (name: string, version: string): string =>
  `https://pecl.php.net/get/${name}-${version}.tgz`;

const PhpLine = Schema.String.check(Schema.isPattern(/^\d+\.\d+$/u));

/** Versions the updater can order. Some extensions' oldest releases use other shapes. */
export const PECL_RELEASE_VERSION = /^\d+\.\d+\.\d+(?:(?:alpha|beta|RC)\d+)?$/iu;

const PhpExtensionPin = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(PECL_RELEASE_VERSION)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  url: Schema.String,
  /**
   * Unpack the archive's single top-level directory into `/tmp/<name>-<version>`. GitHub commit
   * archives need this; omit it on PECL release tarballs.
   */
  stripRoot: Schema.optionalKey(Schema.Literal(true)),
  /** Why this pin is not the PECL tarball, or why its checksum can move. */
  comment: Schema.optionalKey(Schema.String),
  /** PHP versions that use this release. */
  php: Schema.Array(PhpLine),
});
export type PhpExtensionPin = typeof PhpExtensionPin.Type;

/** Group pins that are the same tarball and unpack, even when they share a version string. */
export const phpExtensionPinIdentity = (
  pin: Pick<PhpExtensionPin, "version" | "sha256" | "url" | "stripRoot">,
): string => JSON.stringify([pin.version, pin.sha256, pin.url, pin.stripRoot === true]);

export const PhpExtensionPins = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  extensions: Schema.Record(Schema.String, Schema.Array(PhpExtensionPin)),
  /**
   * Newest release, by extension and PHP version, that a review found not to build or load. The
   * updater leaves that pair alone until PECL has something newer.
   */
  broken: Schema.Record(Schema.String, Schema.Record(PhpLine, Schema.String)),
});
export type PhpExtensionPins = typeof PhpExtensionPins.Type;

export const readPhpExtensionPins = async (path: string): Promise<PhpExtensionPins> =>
  Schema.decodeUnknownSync(PhpExtensionPins)(await Bun.file(path).json());

/** Whether an extension comes from PECL on a PHP version: not loaded already, nor in PHP's own source. */
export const needsPeclRelease = (name: PhpExtensionName, php: SupportedPhpVersion): boolean =>
  !phpLoadedExtensions(php).has(name) && PHP_EXTENSION_RECIPES[name].core?.includes(php) !== true;

export const pinFor = (pins: PhpExtensionPins, name: string, php: string): PhpExtensionPin | undefined =>
  pins.extensions[name]?.find((pin) => pin.php.includes(php));

export interface PhpExtensionPinChange {
  readonly name: PhpExtensionName;
  readonly php: string;
  readonly before: PhpExtensionPin | undefined;
  readonly after: PhpExtensionPin;
}

/** Pairs whose release changed. Moving another PHP version on or off a shared release is not a change. */
export const changedPhpExtensionPins = (
  baseline: PhpExtensionPins,
  candidate: PhpExtensionPins,
): ReadonlyArray<PhpExtensionPinChange> =>
  PHP_EXTENSION_NAMES.flatMap((name) =>
    (candidate.extensions[name] ?? [])
      .flatMap((after) => after.php.map((php) => ({ name, php, before: pinFor(baseline, name, php), after })))
      .filter(
        ({ before, after }) =>
          before?.version !== after.version ||
          before.sha256 !== after.sha256 ||
          before.url !== after.url ||
          before.stripRoot !== after.stripRoot,
      )
      .sort((left, right) => left.php.localeCompare(right.php)),
  );
