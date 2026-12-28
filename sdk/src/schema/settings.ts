import { Predicate, Schema, SchemaIssue } from "effect";
import { MYSQL_CNF_KEY_PATTERN } from "../settings/mysql-cnf.ts";
import { INI_KEY_PATTERN } from "../settings/php-ini.ts";
import { LANDOFILE_MERGE_DIRECTIVE } from "./landofile-directive.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";
import { formatValidationIssuePath } from "./validation-issue-path.ts";

// ==== Service settings maps ===================================================
// Flat maps of directive name to value that a service type renders into its own
// configuration file. Keys are spelled exactly as the target file spells them, so
// a dotted directive such as date.timezone is one key, never a nested map.

const SettingsScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

const leafPaths = (value: unknown, prefix: string): ReadonlyArray<string> =>
  isNestedMap(value)
    ? Object.entries(value).flatMap(([key, nested]) => leafPaths(nested, `${prefix}.${key}`))
    : [prefix];

const isNestedMap = (value: unknown): value is object =>
  Predicate.isObject(value) && !Array.isArray(value) && !Object.hasOwn(value, LANDOFILE_MERGE_DIRECTIVE);

type NestedMapMessage = (key: string, value: object) => string;

const LOCAL_EDIT_ADVICE = "Add --local if editing .lando.local.yml.";

// A nested map is reported once, by name, before its value would fail as a non-scalar.
// Authoring decodes keep this entry check, so the fragment and effective findings match.
const flatValues = (nestedMessage: NestedMapMessage) =>
  Schema.makeFilter(
    (input: unknown, _ast, options) => {
      if (!Predicate.isObject(input)) return undefined;
      const issues: Array<Schema.FilterIssue> = [];
      for (const [key, value] of Object.entries(input)) {
        if (!isNestedMap(value)) continue;
        issues.push({
          path: [key],
          issue: new SchemaIssue.InvalidValue(
            { message: nestedMessage(key, value), "lando/issue-reason": "settings.nested-map" },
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

const flatSettingsMap = <A, I>(
  value: Schema.Codec<A, I>,
  options: {
    readonly description: string;
    readonly expected: string;
    readonly keyPattern: RegExp;
    readonly keyMessage: (key: string) => string;
    readonly nestedMessage: NestedMapMessage;
  },
) =>
  propertyNameCheckedRecord(
    Schema.Record(Schema.String, value).annotate({
      description: options.description,
      expected: options.expected,
    }),
    indexedPropertyNameCheck(options.keyPattern, options.keyMessage, "settings.key"),
    flatValues(options.nestedMessage),
  ).annotate({ description: options.description });

// ==== PHP ini =================================================================

export const INI_SETTINGS_DESCRIPTION =
  "PHP services: php.ini directives, keyed by the directive name exactly as php.ini spells it (date.timezone, xdebug.start_with_request). Values are text, numbers, or booleans; extension and zend_extension also take a list. Lando writes them to a read-only drop-in that PHP reads after every other ini file, so changing them restarts the service without rebuilding its image.";

const IniList = Schema.Array(SettingsScalar).check(
  Schema.isMinLength(1, { message: "An ini list needs at least one value; remove the key to unset it." }),
);

const IniValue = Schema.Union([SettingsScalar, IniList]).annotate({
  message: "An ini value must be text, a number, a boolean, or a non-empty list of those.",
});

/** The dotted spelling and CLI selector that replace a nested map under `field`. */
const nestedDottedMessage =
  (field: string, names: string): NestedMapMessage =>
  (key, value) => {
    const [first = key, ...rest] = leafPaths(value, key);
    const others = rest.length === 0 ? "" : ` (and ${rest.join(", ")})`;
    return `${field} keys are flat ${names}, so ${first} is one key, not a nested map. Write "${first}": <value>${others} under ${field}, or run: lando app:config:set 'services.<service>.${field}["${first}"]' <value>. ${LOCAL_EDIT_ADVICE}`;
  };

export const IniSettings = flatSettingsMap(IniValue, {
  description: INI_SETTINGS_DESCRIPTION,
  expected: "a map of php.ini directive names to values",
  keyPattern: INI_KEY_PATTERN,
  keyMessage: (key) =>
    `${JSON.stringify(key)} is not a php.ini directive name. Use the name exactly as php.ini spells it: letters, digits, _ and -, with dots between segments, such as date.timezone.`,
  nestedMessage: nestedDottedMessage("ini", "php.ini directive names"),
});
export type IniSettings = typeof IniSettings.Type;

// ==== MySQL and MariaDB server options ========================================

export const CNF_SETTINGS_DESCRIPTION =
  "MySQL and MariaDB services: server options, keyed by the option name as my.cnf spells it (max_allowed_packet, sql_mode), without a [mysqld] section. Values are text, numbers, or booleans. Lando writes them to a read-only option file that the server reads after its other option files, so changing them restarts the service without rebuilding its image.";

// Option groups the server itself reads, optionally for one release series: [mysqld], [mariadb-11.8].
const SERVER_GROUP = /^(?:mysqld|server|mariadbd?)(?:-[0-9.]+)?$/u;

/** The flat spelling and CLI selector that replace a nested map under `cnf`. */
const nestedCnfMessage = (key: string, value: object): string => {
  const serverGroup = SERVER_GROUP.test(key);
  const leaves = serverGroup
    ? Object.entries(value).flatMap(([option, nested]) => leafPaths(nested, option))
    : leafPaths(value, key);
  const [first = serverGroup ? "<option>" : key, ...rest] = leaves;
  const others = rest.length === 0 ? "" : ` (and ${rest.join(", ")})`;
  const path = first === "<option>" ? `cnf.${first}` : formatValidationIssuePath(["cnf", first]);
  const selector = path.includes("[") ? `'services.<service>.${path}'` : `services.<service>.${path}`;
  const fix = `Write ${first}: <value>${others} under cnf, or run: lando app:config:set ${selector} <value>. ${LOCAL_EDIT_ADVICE}`;
  return serverGroup
    ? `cnf options go directly under cnf, without a [${key}] section. ${fix}`
    : `cnf holds server options as flat names, so ${first} is one key, not a nested map. ${fix} Settings for other programs, such as a [client] section, belong in your own file, set with configFiles.server.`;
};

export const CnfSettings = flatSettingsMap(
  SettingsScalar.annotate({ message: "A cnf value must be text, a number, or a boolean." }),
  {
    description: CNF_SETTINGS_DESCRIPTION,
    expected: "a map of MySQL or MariaDB server option names to values",
    keyPattern: MYSQL_CNF_KEY_PATTERN,
    keyMessage: (key) =>
      `${JSON.stringify(key)} is not a MySQL or MariaDB option name. Use the name as my.cnf spells it: start with a letter, then letters, digits, _ and -, with dots only for component variables, such as max_allowed_packet or validate_password.policy.`,
    nestedMessage: nestedCnfMessage,
  },
);
export type CnfSettings = typeof CnfSettings.Type;

// ==== PostgreSQL settings =====================================================

export const CONF_SETTINGS_DESCRIPTION =
  "PostgreSQL services: server settings, keyed by the setting name as postgresql.conf spells it (max_connections, auto_explain.log_min_duration). Values are text, numbers, or booleans. Lando passes them to the server on its command line, where they win over every configuration file, so changing them restarts the service without rebuilding its image.";

const CONF_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)*$/u;

export const ConfSettings = flatSettingsMap(
  SettingsScalar.annotate({
    message:
      "A conf value must be text, a number, or a boolean. Write a list as one comma-separated text value, such as pg_stat_statements,auto_explain.",
  }),
  {
    description: CONF_SETTINGS_DESCRIPTION,
    expected: "a map of PostgreSQL setting names to values",
    keyPattern: CONF_KEY_PATTERN,
    keyMessage: (key) =>
      `${JSON.stringify(key)} is not a PostgreSQL setting name. Use the name as postgresql.conf spells it: start with a letter or _, then letters, digits, _ and $, with a dot only after an extension's name, such as max_connections or auto_explain.log_min_duration.`,
    nestedMessage: nestedDottedMessage("conf", "postgresql.conf setting names"),
  },
);
export type ConfSettings = typeof ConfSettings.Type;
