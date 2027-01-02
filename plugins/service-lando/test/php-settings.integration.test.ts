import { describe, expect, test } from "bun:test";

import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { phpIniDialect } from "@lando/sdk/settings";
import { Effect } from "effect";

import { type SupportedPhpVersion, phpImageFor } from "../src/services/default-images.ts";
import { SUPPORTED_PHP_VERSIONS, php83ServiceType } from "../src/services/php.ts";
import { PHP_SETTINGS_INI_PATH } from "../src/services/php-settings.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";
import { acquireLiveApp, acquireTempAppRoot, execUntil } from "./support/live-app-scope.ts";

/** Authored value and the exact string PHP's configuration must hold for it. */
const LITERALS: ReadonlyArray<readonly [key: string, authored: string | number | boolean, expected: string]> =
  [
    ["lando.t.bare", "256M", "256M"],
    ["lando.t.word", "debug", "debug"],
    ["lando.t.dotted", "1.2.3-rc", "1.2.3-rc"],
    ["lando.t.constant", "E_ALL", "E_ALL"],
    ["lando.t.constant2", "PHP_VERSION", "PHP_VERSION"],
    ["lando.t.spaces", "a b  c ", "a b  c "],
    ["lando.t.semicolon", "a;b # c", "a;b # c"],
    ["lando.t.equals", "a=b", "a=b"],
    ["lando.t.dquote", 'say "hi"', 'say "hi"'],
    ["lando.t.backslash", "C:\\dir\\", "C:\\dir\\"],
    ["lando.t.operators", "a{b}c|d&e~f!g(h)^i[j]", "a{b}c|d&e~f!g(h)^i[j]"],
    ["lando.t.squote", "it's", "it's"],
    ["lando.t.squote_escapes", 'it\'s \\ "x" \\"', 'it\'s \\ "x" \\"'],
    ["lando.t.squote_dollar", "it's $HOME {x}", "it's $HOME {x}"],
    ["lando.t.interpolation", "${HOME}/x", "${HOME}/x"],
    ["lando.t.reserved_off", "off", "off"],
    ["lando.t.reserved_none", "None", "None"],
    ["lando.t.reserved_true", "TRUE", "TRUE"],
    ["lando.t.reserved_null", "null", "null"],
    ["lando.t.empty", "", ""],
    ["lando.t.unicode", "héllo ☃", "héllo ☃"],
    ["lando.t.on", true, "1"],
    ["lando.t.off", false, ""],
    ["lando.t.int", 300, "300"],
    ["lando.t.negative", -1, "-1"],
    ["lando.t.fraction", 0.5, "0.5"],
    ["lando.t.big", 1e21, "1000000000000000000000"],
  ];

const MISSING_EXTENSIONS = ["lando_missing_ext_a", "lando_missing_ext_b"] as const;

const ini = {
  ...Object.fromEntries(LITERALS.map(([key, authored]) => [key, authored])),
  error_reporting: "E_ALL & ~E_DEPRECATED",
  extension: [...MISSING_EXTENSIONS],
};

// Prints one JSON line: every literal as PHP's configuration holds it, the
// evaluated error_reporting next to PHP's own value for the expression, the
// scanned files, and every constant name PHP would substitute for unquoted text.
const PROBE = `
$keys = json_decode($argv[1], true);
$values = [];
foreach ($keys as $key) { $values[$key] = get_cfg_var($key); }
echo "\\nLANDO-PROBE ", json_encode([
  "values" => $values,
  "errorReporting" => ini_get("error_reporting"),
  "expectedErrorReporting" => (string) (E_ALL & ~E_DEPRECATED),
  "scanned" => array_values(array_filter(array_map("trim", explode(",", (string) php_ini_scanned_files())))),
  "constants" => array_keys(get_defined_constants()),
]), "\\n";
`;

const probe = (version: SupportedPhpVersion) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      if (socketPath === undefined) throw new Error("a live provider socket is required");
      const appRoot = yield* acquireTempAppRoot("lando-php-settings-");
      const plan = yield* composeCatalogConfigPlan({
        serviceType: php83ServiceType,
        slug: `phpini${version.replace(".", "")}-${crypto.randomUUID().slice(0, 8)}`,
        serviceName: "appserver",
        appRoot,
        // An official CLI image needs no Lando build, so the probe exercises only the drop-in.
        service: {
          type: `php:${version}`,
          via: "cli",
          image: phpImageFor(version, "cli"),
          command: ["sleep", "infinity"],
          webroot: "/tmp",
          appMount: false,
          home: false,
          ini,
        },
        source: "php-settings.integration.test",
      });
      const app = yield* acquireLiveApp({ plan, socketPath });
      return yield* execUntil({
        app,
        service: "appserver",
        command: ["php", "-r", PROBE, JSON.stringify(LITERALS.map(([key]) => key))],
        accept: (result) => result.stdout.includes("LANDO-PROBE "),
        timeoutMs: 60_000,
      });
    }),
  );

describe("PHP ini settings — live conformance through real PHP", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined).each([...SUPPORTED_PHP_VERSIONS])(
    "PHP %s reads every rendered value back literally from the last scanned file",
    async (version) => {
      // Given / When: a running official PHP image with the rendered drop-in mounted.
      const result = await Effect.runPromise(probe(version));
      const line = result.stdout.split("\n").find((entry) => entry.startsWith("LANDO-PROBE "));
      const observed = JSON.parse(line?.slice("LANDO-PROBE ".length) ?? "null");

      // Then: each literal, the evaluated expression, and the repeated extension lines.
      expect(observed.values).toEqual(
        Object.fromEntries(LITERALS.map(([key, , expected]) => [key, expected])),
      );
      expect(observed.errorReporting).toBe(observed.expectedErrorReporting);
      expect(observed.scanned.at(-1)).toBe(PHP_SETTINGS_INI_PATH);
      // PHP substitutes an unquoted constant name, so the dialect must quote every one.
      const unquoted = observed.constants.filter((name: string) => {
        const written = phpIniDialect.value("lando.t.constant", name);
        return written._tag === "Text" && !written.text.startsWith("'");
      });
      expect(unquoted).toEqual([]);
      const output = `${result.stdout}\n${result.stderr}`;
      for (const extension of MISSING_EXTENSIONS) expect(output).toContain(extension);
      expect(output).not.toMatch(/syntax error|PHP Parse/iu);
    },
    300_000,
  );
});
