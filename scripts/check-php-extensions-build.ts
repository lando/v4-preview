import { resolve } from "node:path";
import {
  type PhpDebianSuite,
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
  isPhpDebianSuite,
  phpImageFor,
  phpStockDebianSuite,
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
import { type PhpBuildCheck, parseSupportedPhpVersion, runPhpBuildChecks } from "./php-build-check.ts";
import { PHP_EXTENSION_PINS_PATH, readPhpExtensionPins } from "./php-extension-pins.ts";

const USAGE = `Usage: bun run scripts/check-php-extensions-build.ts <php>:<extension>[,<extension>]... | <php>:all | all
Each argument is one image build. "all" builds every extension that PHP version supports on top of
Lando's own PHP layer, and compares the extensions that layer already loads with the catalog.`;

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
$startup = shell_exec("php -d display_errors=stderr -d display_startup_errors=1 -m 2>&1 >/dev/null");
if (trim((string) $startup) !== "") { $problems[] = "PHP printed at startup: " . $startup; }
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

const suiteFor = (php: SupportedPhpVersion): PhpDebianSuite => {
  const requested = process.env.LANDO_PHP_DEBIAN_SUITE;
  if (requested === undefined || requested === "") return phpStockDebianSuite(php);
  if (!isPhpDebianSuite(requested)) {
    throw new TypeError(`Unknown LANDO_PHP_DEBIAN_SUITE ${requested}. Use bookworm, bullseye, or trixie.`);
  }
  return requested;
};

const checkFor = (argument: string): PhpBuildCheck => {
  const [line = "", list = "", ...extra] = argument.split(":");
  if (list === "" || extra.length > 0) throw new TypeError(USAGE);
  const php = parseSupportedPhpVersion(line);
  const suite = suiteFor(php);
  const loaded = phpLoadedExtensions(php);
  const all = list === "all";
  const names = all
    ? installablePhpExtensions(php, suite)
    : list.split(",").map((name) => {
        if (!isPhpExtensionName(name)) throw new TypeError(`Unknown PHP extension: ${name}`);
        return name;
      });
  const step = phpExtensionsBuildStep(php, names, suite);
  if (step === undefined) throw new TypeError(`${argument}: the PHP image already loads every one of these.`);
  return {
    subject: all ? `all ${names.length} extensions` : names.join(", "),
    image: phpImageFor(php, "cli", suite),
    ...(all ? { before: `${phpPrerequisitesCommand(php, suite)} && ${LIST_LOADED}` } : {}),
    step,
    verify: verifySource({ php, names, loadedBefore: all ? loaded : undefined }),
  };
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) throw new TypeError(USAGE);
  // A proposed pin becomes shell and PHP text below, so refuse one that is not a plain version first.
  await readPhpExtensionPins(resolve(import.meta.dirname, "..", PHP_EXTENSION_PINS_PATH));
  const targets = args.flatMap((argument) =>
    argument === "all" ? SUPPORTED_PHP_VERSIONS.map((php) => `${php}:all`) : [argument],
  );
  await runPhpBuildChecks(targets.map(checkFor));
}
