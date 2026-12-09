import { Predicate, Schema, SchemaIssue } from "effect";
import { INI_KEY_PATTERN } from "../settings/php-ini.ts";
import { LANDOFILE_MERGE_DIRECTIVE } from "./landofile-directive.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";

// ==== Service settings maps ===================================================
// Flat maps of directive name to value that a service type renders into its own
// configuration file. Keys are spelled exactly as the target file spells them, so
// a dotted directive such as date.timezone is one key, never a nested map.

export const INI_SETTINGS_DESCRIPTION =
  "PHP services: php.ini directives, keyed by the directive name exactly as php.ini spells it (date.timezone, xdebug.start_with_request). Values are text, numbers, or booleans; extension and zend_extension also take a list. Lando writes them to a read-only drop-in that PHP reads after every other ini file, so changing them restarts the service without rebuilding its image.";

const SettingsScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

const IniList = Schema.Array(SettingsScalar).check(
  Schema.isMinLength(1, { message: "An ini list needs at least one value; remove the key to unset it." }),
);

const IniValue = Schema.Union([SettingsScalar, IniList]).annotate({
  message: "An ini value must be text, a number, a boolean, or a non-empty list of those.",
});

const leafPaths = (value: unknown, prefix: string): ReadonlyArray<string> =>
  isNestedMap(value)
    ? Object.entries(value).flatMap(([key, nested]) => leafPaths(nested, `${prefix}.${key}`))
    : [prefix];

/** The dotted spelling and CLI selector that replace a nested map under `ini`. */
const nestedIniMessage = (key: string, value: unknown): string => {
  const [first = key, ...rest] = leafPaths(value, key);
  const others = rest.length === 0 ? "" : ` (and ${rest.join(", ")})`;
  return `ini keys are flat php.ini directive names, so ${first} is one key, not a nested map. Write "${first}": <value>${others} under ini, or run: lando app:config:set 'services.<service>.ini["${first}"]' <value>`;
};

const isNestedMap = (value: unknown): value is object =>
  Predicate.isObject(value) && !Array.isArray(value) && !Object.hasOwn(value, LANDOFILE_MERGE_DIRECTIVE);

// A nested map is reported once, by name, before its value would fail as a non-scalar.
// Authoring decodes keep this entry check, so the fragment and effective findings match.
const flatIniValues = Schema.makeFilter(
  (input: unknown, _ast, options) => {
    if (!Predicate.isObject(input)) return undefined;
    const issues: Array<Schema.FilterIssue> = [];
    for (const [key, value] of Object.entries(input)) {
      if (!isNestedMap(value)) continue;
      issues.push({
        path: [key],
        issue: new SchemaIssue.InvalidValue(
          { message: nestedIniMessage(key, value), "lando/issue-reason": "settings.nested-map" },
          value,
          options,
        ),
      });
      if (options.errors !== "all") return issues;
    }
    return issues.length === 0 ? undefined : issues;
  },
  { "~structural": true, "lando/authoring-entry-check": true },
);

export const IniSettings = propertyNameCheckedRecord(
  Schema.Record(Schema.String, IniValue).annotate({
    description: INI_SETTINGS_DESCRIPTION,
    expected: "a map of php.ini directive names to values",
  }),
  indexedPropertyNameCheck(
    INI_KEY_PATTERN,
    (key) =>
      `${JSON.stringify(key)} is not a php.ini directive name. Use the name exactly as php.ini spells it: letters, digits, _ and -, with dots between segments, such as date.timezone.`,
    "settings.key",
  ),
  flatIniValues,
).annotate({ description: INI_SETTINGS_DESCRIPTION });
export type IniSettings = typeof IniSettings.Type;
