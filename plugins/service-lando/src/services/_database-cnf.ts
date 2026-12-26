import type { MysqlFamily } from "@lando/sdk/database-creds";
import type { ServiceConfig } from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";
import { type SettingsScalar, mysqlCnfDialect, renderSettings } from "@lando/sdk/settings";
import { hasKnownLauncher } from "./_data-version.ts";
import {
  ServiceConfigIssue,
  type ServiceConfigWarning,
  serviceFeatureValidateEffective,
} from "./_feature-helpers.ts";
import {
  authoredSettings,
  settingNameIssue,
  settingsFileMount,
  settingsHeader,
  settingsRenderingIssues,
  settingsText,
  throwAll,
} from "./_settings-file.ts";

type Cnf = NonNullable<ServiceConfig["cnf"]>;

/**
 * Only the server reads `$MYSQL_HOME/my.cnf`, after every global option file, and it
 * stays readable when host AppArmor blocks the image's /etc/my.cnf and its includes.
 */
export const MYSQL_CNF_HOME = "/etc/mysql/lando";

/** The MariaDB file sorts after `99-lando.cnf`, where `configFiles.server` is mounted. */
const DATABASES = {
  mysql: { label: "MySQL", target: `${MYSQL_CNF_HOME}/my.cnf` },
  mariadb: { label: "MariaDB", target: "/etc/mysql/conf.d/zz-lando-settings.cnf" },
} as const satisfies Record<MysqlFamily, { readonly label: string; readonly target: string }>;

/**
 * The option a name sets. The server reads `-` and `_` as the same character, and `loose_`
 * only changes what happens when it does not know the option.
 */
const optionName = (key: string): string => key.replaceAll("-", "_").replace(/^loose_/u, "");

/** Options that would break the parts of the service Lando runs, and what to do instead. */
const MANAGED_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["port", "Remove it from cnf and set port: on the service."],
  ["socket", "Remove it. Lando's own clients connect through the socket path the image sets."],
  ["datadir", "Remove it. Lando keeps the database volume at /var/lib/mysql."],
  [
    "bind_address",
    "Remove it. Other services and Lando's health check connect over the network, on every address by default.",
  ],
  ["skip_networking", "Remove it. Other services and Lando's health check connect over the network."],
  ["skip_grant_tables", "Remove it. To change the database user or passwords, set creds:."],
]);

const LOG_BIN_OFF_OPTIONS: ReadonlySet<string> = new Set(["skip_log_bin", "disable_log_bin"]);

/** Options whose value must match the one the data directory was created with. */
const CREATION_OPTIONS: ReadonlySet<string> = new Set([
  "innodb_data_file_path",
  "innodb_data_home_dir",
  "innodb_log_group_home_dir",
  "innodb_page_size",
  "innodb_undo_directory",
  "lower_case_table_names",
]);

const binaryLogEntry = (cnf: ServiceConfig["cnf"]) =>
  Object.entries(cnf ?? {}).find(([key]) => optionName(key) === "log_bin");

/** Whether `cnf` decides about binary logging, so the launcher must not. */
export const setsBinaryLog = (cnf: ServiceConfig["cnf"]): boolean => binaryLogEntry(cnf) !== undefined;

/**
 * `log_bin` takes a file name, not a switch: the server reads `log_bin = OFF` as
 * "log to a file named OFF". A boolean is written as the lines that do switch it.
 */
const serverEntries = (cnf: Cnf): Readonly<Record<string, SettingsScalar>> => {
  const [key, value] = binaryLogEntry(cnf) ?? [];
  if (key === undefined || typeof value !== "boolean") return cnf;
  const { [key]: _switch, ...rest } = cnf;
  return { ...rest, ...(value ? { log_bin: "binlog" } : { skip_log_bin: true }) };
};

const renderCnf = (cnf: Cnf) =>
  renderSettings(mysqlCnfDialect, { header: settingsHeader("cnf"), entries: serverEntries(cnf) });

const unprovenRuntimeIssue = (
  service: ServiceConfig,
  family: MysqlFamily,
): ServiceConfigIssue | undefined => {
  const { label } = DATABASES[family];
  if (hasKnownLauncher(service, family)) return undefined;
  const builds = service.build !== undefined && "context" in service.build;
  return new ServiceConfigIssue(
    ["cnf"],
    `This ${label} service ${builds ? "builds its own image" : `runs an image Lando cannot prove is the official ${family} image`}, so Lando cannot tell which option files its server reads and cannot apply cnf: settings.`,
    {
      reason: "settings.unproven-runtime",
      suggestion: `Mount your own option file where your image's server reads it with mounts:, or remove image: or the build context to use Lando's ${label} image.`,
    },
  );
};

const optionIssues = (cnf: Cnf): ReadonlyArray<ServiceConfigIssue> => {
  const nameIssue = settingNameIssue({
    field: "cnf",
    noun: "option",
    settings: cnf,
    nameOf: optionName,
    managed: MANAGED_OPTIONS,
    sameNameRule: "The server reads - and _ as the same character and ignores a loose_ prefix",
  });
  return Object.entries(cnf).flatMap(([key, value]) => {
    const name = optionName(key);
    const issue = (message: string, reason: string, suggestion: string) =>
      new ServiceConfigIssue(["cnf", key], message, { reason, suggestion });
    const refusedName = nameIssue(key);
    if (refusedName !== undefined) return [refusedName];
    if (LOG_BIN_OFF_OPTIONS.has(name))
      return [
        issue(
          `${key} turns binary logging off even when its value is false.`,
          "settings.value",
          `Remove ${key} and set log_bin: false to turn binary logging off, or log_bin: true to turn it on.`,
        ),
      ];
    if (
      name === "log_bin" &&
      typeof value !== "boolean" &&
      /^(?:|\d+|on|off|true|false|yes|no)$/iu.test(String(value))
    )
      return [
        issue(
          `${key} is ${JSON.stringify(value)}, which the server reads as a log file name, not as on or off.`,
          "settings.value",
          `Set ${key}: true to turn binary logging on, ${key}: false to turn it off, or a file name such as mysql-bin.`,
        ),
      ];
    return [];
  });
};

/** Refuse `cnf` settings Lando cannot deliver, or that conflict with what it manages. */
export const validateDatabaseCnf = (service: ServiceConfig, family: MysqlFamily): void => {
  const cnf = authoredSettings(service.cnf);
  if (cnf === undefined) return;
  const unproven = unprovenRuntimeIssue(service, family);
  if (unproven !== undefined) throwAll([unproven]);
  throwAll([
    ...settingsRenderingIssues("cnf", renderCnf(cnf)),
    ...optionIssues(cnf),
    ...(family === "mysql" && service.environment?.MYSQL_HOME !== undefined
      ? [
          new ServiceConfigIssue(
            ["environment", "MYSQL_HOME"],
            `MYSQL_HOME conflicts with cnf:. Lando sets it to ${MYSQL_CNF_HOME} so the server reads the cnf: settings.`,
            "Remove MYSQL_HOME, or remove cnf: and keep these options in your own my.cnf.",
          ),
        ]
      : []),
  ]);
};

const creationWarnings = (
  cnf: ServiceConfig["cnf"],
  serviceName: string,
): ReadonlyArray<ServiceConfigWarning> =>
  Object.keys(cnf ?? {})
    .filter((key) => CREATION_OPTIONS.has(optionName(key)))
    .map((key) => ({
      reason: "settings.fixed-at-creation",
      path: ["cnf", key],
      message: `${key} has to match the value the database was created with. Changing it on an existing database can stop the server from starting or hide existing tables.`,
      suggestion: `Set ${key} before the first lando start. For an existing database, run lando db:export first, then change ${key}, run lando storage:reset -s ${serviceName}, and import the dump with lando db:import.`,
    }));

/** Effective validation for a database feature that applies `creds`, `cnf`, and `configFiles.server`. */
export const claimsCredsAndCnf = (featureId: string) =>
  serviceFeatureValidateEffective(featureId, (ctx) => ({
    handledServiceFields: ["creds", "cnf", "configFiles.server"],
    warnings: creationWarnings(ctx.normalizedConfig.cnf, ctx.serviceName),
  }));

/**
 * Mount the option file for authored `cnf` and, for MySQL, point the server at it.
 * Returns whether `cnf` sets anything.
 */
export const applyDatabaseCnf = (ctx: ServiceFeatureContext, family: MysqlFamily): boolean => {
  const cnf = authoredSettings(ctx.normalizedConfig.cnf);
  if (cnf === undefined) return false;
  ctx.addMount(
    settingsFileMount({
      field: "cnf",
      target: DATABASES[family].target,
      content: `[mysqld]\n${settingsText("cnf", renderCnf(cnf))}`,
      authoredMounts: ctx.authoredMounts,
      reservedMountSuggestion:
        "Remove that mount and set your own option file with configFiles.server, which works together with cnf:, or remove cnf:.",
    }),
  );
  if (family === "mysql") ctx.addEnv("MYSQL_HOME", MYSQL_CNF_HOME);
  return true;
};
