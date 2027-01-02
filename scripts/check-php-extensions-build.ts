import { resolve } from "node:path";
import { Schema } from "effect";
import {
  DEFAULT_PHP_VERSION,
  PHP_DEBIAN_SUITES,
  PHP_STOCK_DEBIAN_SUITE,
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
  phpImageFor,
} from "../plugins/service-lando/src/services/default-images.ts";
import {
  type PhpExtensionName,
  installablePhpExtensions,
  isPhpExtensionName,
  phpExtensionSource,
  phpLoadedExtensions,
} from "../plugins/service-lando/src/services/php-extension-catalog.ts";
import { phpExtensionsBuildStep } from "../plugins/service-lando/src/services/php-extensions.ts";
import { phpPrerequisitesCommand } from "../plugins/service-lando/src/services/php-prerequisites.ts";
import { xdebugBuildCheck } from "./check-xdebug-build.ts";
import { type PhpBuildCheck, parseSupportedPhpVersion, runPhpBuildChecks } from "./php-build-check.ts";
import {
  PHP_EXTENSION_PINS_PATH,
  PhpExtensionPins,
  changedPhpExtensionPins,
  readPhpExtensionPins,
} from "./php-extension-pins.ts";

const USAGE = `Usage: bun run scripts/check-php-extensions-build.ts <php>[-<suite>]:<extension>[,<extension>]... | <php>[-<suite>]:all | all
       bun run scripts/check-php-extensions-build.ts --changed-since <revision>
Each argument is one image build. <suite> is its Debian suite (${PHP_DEBIAN_SUITES.join(" or ")}), as in
"8.3-trixie:imap"; without one it is the suite of Lando's own image for that PHP version. "all" builds
every extension that PHP version supports on top of Lando's own PHP layer, and compares the extensions
that layer already loads with the catalog. It builds Xdebug too, in its own image, because Xdebug
compiles the same way.
"--changed-since" builds the pins changed since this branch left a revision. If how extensions build changed, it
builds "all" on the oldest, default, and newest PHP versions too, each on its own suite and on trixie.`;

/** Files that decide how every extension builds, or how this check judges the result. */
const BUILD_SOURCES: ReadonlySet<string> = new Set([
  "plugins/service-lando/src/services/_build-download.ts",
  "plugins/service-lando/src/services/default-images.ts",
  "plugins/service-lando/src/services/php-extension-catalog.ts",
  "plugins/service-lando/src/services/php-extensions.ts",
  "plugins/service-lando/src/services/php-file-acquisition.ts",
  "plugins/service-lando/src/services/php-imap-libc-client.ts",
  "plugins/service-lando/src/services/php-parallel-builds.ts",
  "plugins/service-lando/src/services/php-pecl-build.ts",
  "plugins/service-lando/src/services/php-prerequisites.ts",
  "plugins/service-lando/src/services/php-xdebug.ts",
  "scripts/check-php-extensions-build.ts",
  "scripts/check-xdebug-build.ts",
  "scripts/php-build-check.ts",
  "scripts/php-extension-pins.ts",
]);

/** The builds that cover a change, as arguments to this script. */
export const changedBuildTargets = (change: {
  readonly paths: ReadonlyArray<string>;
  readonly before: PhpExtensionPins;
  readonly after: PhpExtensionPins;
}): ReadonlyArray<string> => {
  const full = change.paths.some((path) => BUILD_SOURCES.has(path))
    ? SUPPORTED_PHP_VERSIONS.filter(
        (php, index, all) => index === 0 || index === all.length - 1 || php === DEFAULT_PHP_VERSION,
      )
    : [];
  const pins = Map.groupBy(changedPhpExtensionPins(change.before, change.after), ({ php }) => php);
  return [
    ...full.flatMap((php) => [
      `${php}:all`,
      ...(PHP_STOCK_DEBIAN_SUITE[php] === "trixie" ? [] : [`${php}-trixie:all`]),
    ]),
    ...[...pins]
      .filter(([php]) => !full.some((covered) => covered === php))
      .map(([php, changes]) => `${php}:${changes.map(({ name }) => name).join(",")}`),
  ];
};

/** A PHP array literal of strings. Every value here is a catalog name or a pinned version. */
const phpList = (values: Iterable<string>): string => JSON.stringify([...values]);

const verifySource = (input: {
  readonly php: SupportedPhpVersion;
  readonly names: ReadonlyArray<PhpExtensionName>;
  readonly loadedBefore: Iterable<string> | undefined;
}): string => {
  const pecl = input.names.flatMap((name) => {
    const source = phpExtensionSource(name, input.php);
    return source?.kind === "pecl" ? [`"${name}" => "${source.release.version}"`] : [];
  });
  return `
$problems = [];
foreach (${phpList(input.names)} as $name) {
  if (!extension_loaded($name)) { $problems[] = "$name is not loaded"; }
}
foreach ([${pecl.join(", ")}] as $name => $version) {
  if (phpversion($name) !== $version) { $problems[] = "$name is version " . var_export(phpversion($name), true) . ", not $version"; }
}
$before = @file("/tmp/lando-loaded-before", FILE_IGNORE_NEW_LINES);
$expected = ${input.loadedBefore === undefined ? "false" : phpList(input.loadedBefore)};
if ($expected !== false) {
  foreach (array_diff($expected, $before) as $name) { $problems[] = "the catalog says $name is loaded already, but it is not"; }
  foreach (array_diff($before, $expected) as $name) { $problems[] = "$name is loaded already, but the catalog does not say so"; }
}
if ($problems !== []) { echo implode("\\n", $problems), "\\n"; exit(1); }
`;
};

const LIST_LOADED = `php -r 'foreach (get_loaded_extensions() as $name) { echo str_replace("zend ", "", strtolower($name)), "\\n"; }' > /tmp/lando-loaded-before`;

const checksFor = (argument: string): ReadonlyArray<PhpBuildCheck> => {
  const [, line = "", requested, list = ""] = /^([^:-]+)(?:-([^:]+))?:([^:]+)$/u.exec(argument) ?? [];
  if (list === "") throw new TypeError(USAGE);
  const php = parseSupportedPhpVersion(line);
  const suite =
    requested === undefined
      ? PHP_STOCK_DEBIAN_SUITE[php]
      : PHP_DEBIAN_SUITES.find((known) => known === requested);
  if (suite === undefined)
    throw new TypeError(`Unknown Debian suite ${requested}. Use ${PHP_DEBIAN_SUITES.join(" or ")}.`);
  const loaded = phpLoadedExtensions(php);
  const all = list === "all";
  const names = all
    ? installablePhpExtensions(php)
    : list.split(",").map((name) => {
        if (!isPhpExtensionName(name)) throw new TypeError(`Unknown PHP extension: ${name}`);
        return name;
      });
  const step = phpExtensionsBuildStep(php, names, suite);
  if (step === undefined) throw new TypeError(`${argument}: the PHP image already loads every one of these.`);
  const check = {
    subject: all ? `all ${names.length} extensions` : names.join(", "),
    image: phpImageFor(php, "cli", suite),
    ...(all ? { before: `${phpPrerequisitesCommand(php, suite)} && ${LIST_LOADED}` } : {}),
    step,
    verify: verifySource({ php, names, loadedBefore: all ? loaded : undefined }),
  };
  return all ? [check, xdebugBuildCheck(php, suite)] : [check];
};

const git = (...args: ReadonlyArray<string>): string => {
  const result = Bun.spawnSync(["git", ...args], { cwd: resolve(import.meta.dirname, "..") });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  // A proposed pin becomes shell and PHP text below, so refuse one that is not a plain version first.
  const pins = await readPhpExtensionPins(resolve(import.meta.dirname, "..", PHP_EXTENSION_PINS_PATH));
  const [option, revision] = args;
  if (args.length === 0 || (option === "--changed-since" && (revision === undefined || args.length > 2)))
    throw new TypeError(USAGE);
  const changedSince = (since: string): ReadonlyArray<string> => {
    const base = git("merge-base", since, "HEAD").trim();
    return changedBuildTargets({
      paths: git("diff", "--name-only", base, "--").trimEnd().split("\n"),
      before: Schema.decodeUnknownSync(PhpExtensionPins)(
        JSON.parse(git("show", `${base}:${PHP_EXTENSION_PINS_PATH}`)),
      ),
      after: pins,
    });
  };
  const targets =
    option === "--changed-since" && revision !== undefined
      ? changedSince(revision)
      : args.flatMap((argument) =>
          argument === "all" ? SUPPORTED_PHP_VERSIONS.map((php) => `${php}:all`) : [argument],
        );
  if (targets.length === 0) process.stdout.write("No PHP extension build changed.\n");
  await runPhpBuildChecks(targets.flatMap(checksFor));
}
