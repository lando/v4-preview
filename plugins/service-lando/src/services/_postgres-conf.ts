import type { ServiceConfig } from "@lando/sdk/schema";
import type { SettingsScalar } from "@lando/sdk/settings";
import { decimalNumberText } from "@lando/sdk/yaml";
import { hasKnownLauncher } from "./_data-version.ts";
import { ServiceConfigIssue, serviceFeatureValidateEffective } from "./_feature-helpers.ts";
import { authoredSettings, throwAll } from "./_settings-file.ts";

type Conf = NonNullable<ServiceConfig["conf"]>;

/** Settings that would break the parts of the service Lando runs, and what to do instead. */
const MANAGED_SETTINGS: ReadonlyMap<string, string> = new Map([
  ["port", "Remove it from conf and set port: on the service."],
  ["config_file", "Remove it. To load your own postgresql.conf, set config.server."],
  ["data_directory", "Remove it. Lando keeps the database volume at /var/lib/postgresql/data."],
  [
    "listen_addresses",
    "Remove it. Other services and Lando's health check connect over the network, on every address by default.",
  ],
  [
    "unix_socket_directories",
    "Remove it. Lando's own clients connect through the socket directory the image sets.",
  ],
  ["hba_file", "Remove it. Lando manages the database user through the image's own pg_hba.conf."],
  ["ident_file", "Remove it. Lando manages the database user through the image's own authentication files."],
]);

/** The server ignores letter case in setting names. */
const settingName = (key: string): string => key.toLowerCase();

const valueText = (value: SettingsScalar): string => {
  switch (typeof value) {
    case "boolean":
      return value ? "on" : "off";
    case "number":
      return decimalNumberText(value === 0 ? 0 : value);
    case "string":
      return value;
    default:
      return value satisfies never;
  }
};

const runtimeIssue = (service: ServiceConfig): ServiceConfigIssue | undefined => {
  const unproven = (message: string, suggestion: string) =>
    new ServiceConfigIssue(["conf"], message, { reason: "settings.unproven-runtime", suggestion });
  if (!hasKnownLauncher(service, "postgres")) {
    const builds = service.build !== undefined && "context" in service.build;
    return unproven(
      `This PostgreSQL service ${builds ? "builds its own image" : "runs an image Lando does not know"}, so Lando cannot tell how its server starts and cannot apply conf: settings.`,
      `If the image runs its command the way the official postgres image does, remove conf: and set command: [postgres, -c, name=value]. Otherwise use the image's own way to configure the server, or remove ${builds ? "the build context" : "image:"} to use Lando's PostgreSQL image.`,
    );
  }
  const process =
    service.entrypoint !== undefined ? "entrypoint" : service.command !== undefined ? "command" : undefined;
  return process === undefined
    ? undefined
    : unproven(
        `This PostgreSQL service sets ${process}:, so Lando does not start the server and cannot pass it conf: settings.`,
        `Remove conf: and pass each setting to the server in your own command as -c name=value, or remove ${process}: so Lando starts the server.`,
      );
};

const settingIssues = (conf: Conf): ReadonlyArray<ServiceConfigIssue> => {
  const spellings = Map.groupBy(Object.keys(conf).sort(), settingName);
  return Object.entries(conf).flatMap(([key, value]) => {
    const name = settingName(key);
    const issue = (message: string, reason: string, suggestion: string) =>
      new ServiceConfigIssue(["conf", key], message, { reason, suggestion });
    const managed = MANAGED_SETTINGS.get(name);
    if (managed !== undefined)
      return [issue(`conf sets ${key}, which Lando manages.`, "settings.managed-key", managed)];
    const names = spellings.get(name) ?? [];
    if (names.length > 1)
      return [
        issue(
          `conf sets one setting under ${names.length} names: ${names.join(" and ")}. The server ignores letter case, so only one of them would apply.`,
          "settings.not-repeatable",
          `Keep one spelling, ${name}, in every Landofile that sets it.`,
        ),
      ];
    // The official entrypoint quotes a control character in a way its first-start server misreads.
    if (typeof value === "string" && (/\p{Cc}/u.test(value) || !value.isWellFormed()))
      return [
        issue(
          `${key} contains a newline or another character that cannot be passed to the server.`,
          "settings.unrepresentable",
          `Remove control characters and unpaired surrogates from ${key}. For a value on several lines, load your own postgresql.conf with config.server.`,
        ),
      ];
    return [];
  });
};

/** Refuse `conf` settings Lando cannot deliver, or that conflict with what it manages. */
export const validatePostgresConf = (service: ServiceConfig): void => {
  const conf = authoredSettings(service.conf);
  if (conf === undefined) return;
  const runtime = runtimeIssue(service);
  throwAll(runtime === undefined ? settingIssues(conf) : [runtime]);
};

/** The server arguments for `conf`, in a stable order. */
export const postgresConfArgs = (conf: ServiceConfig["conf"]): ReadonlyArray<string> =>
  Object.entries(conf ?? {})
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([key, value]) => ["-c", `${key}=${valueText(value)}`]);

/** Effective validation for the PostgreSQL feature, which provisions `creds` and applies `conf`. */
export const claimsCredsAndConf = (featureId: string) =>
  serviceFeatureValidateEffective(featureId, () => ({ handledServiceFields: ["creds", "conf"] }));
