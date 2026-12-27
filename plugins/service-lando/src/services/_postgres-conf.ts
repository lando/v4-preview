import { splitComposeCommand } from "@lando/sdk/landofile";
import type { ServiceConfig } from "@lando/sdk/schema";
import type { SettingsScalar } from "@lando/sdk/settings";
import { numberText } from "@lando/sdk/yaml";
import { hasKnownLauncher } from "./_data-version.ts";
import { postgresSettingOf } from "./_extra-args.ts";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import { authoredSettings, settingNameIssue, throwAll } from "./_settings-file.ts";

type Conf = NonNullable<ServiceConfig["conf"]>;

/** Settings that would break the parts of the service Lando runs, and what to do instead. */
const MANAGED_SETTINGS: ReadonlyMap<string, string> = new Map([
  ["port", "Remove it from conf and set port: on the service."],
  ["config_file", "Remove it. To load your own postgresql.conf, set configFiles.server."],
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
      return numberText(value);
    case "string":
      return value;
    default:
      return value satisfies never;
  }
};

const unprovenRuntimeIssue = (service: ServiceConfig): ServiceConfigIssue | undefined => {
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
  const nameIssue = settingNameIssue({
    field: "conf",
    noun: "setting",
    settings: conf,
    nameOf: settingName,
    managed: MANAGED_SETTINGS,
    sameNameRule: "The server ignores letter case",
  });
  return Object.entries(conf).flatMap(([key, value]) => {
    const refusedName = nameIssue(key);
    if (refusedName !== undefined) return [refusedName];
    // The official entrypoint quotes a control character in a way its first-start server misreads.
    if (typeof value === "string" && (/\p{Cc}/u.test(value) || !value.isWellFormed()))
      return [
        new ServiceConfigIssue(
          ["conf", key],
          `${key} contains a newline or another character that cannot be passed to the server.`,
          {
            reason: "settings.unrepresentable",
            suggestion: `Remove control characters and unpaired surrogates from ${key}. For a value on several lines, load your own postgresql.conf with configFiles.server.`,
          },
        ),
      ];
    return [];
  });
};

/** Refuse `conf` settings Lando cannot deliver, or that conflict with what it manages. */
export const validatePostgresConf = (service: ServiceConfig): void => {
  const conf = authoredSettings(service.conf);
  if (conf === undefined) return;
  const unproven = unprovenRuntimeIssue(service);
  throwAll(unproven === undefined ? settingIssues(conf) : [unproven]);
};

/** The server arguments for `conf`, in a stable order. */
export const postgresConfArgs = (conf: ServiceConfig["conf"]): ReadonlyArray<string> =>
  Object.entries(conf ?? {})
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([key, value]) => ["-c", `${key}=${valueText(value)}`]);

/** Only the service's own shell knows what an expansion gives. */
const serverArgs = (
  process: ServiceConfig["command"],
  source: "service" | "image" = "service",
): ReadonlyArray<string> => {
  const argv = typeof process === "string" ? ["sh", "-c", process] : (process ?? []);
  const [program = "", flag, script] = argv;
  const inShell = /(?:^|\/)(?:ba|da|a)?sh$/u.test(program) && flag === "-c" && script !== undefined;
  let words = argv;
  if (inShell) {
    const line = source === "image" ? (script.split(/[\r\n]/u, 1)[0] ?? "") : script;
    words = (splitComposeCommand(line)?.argv ?? []).map((word) =>
      word.includes("$") || (source === "image" && word.includes("`")) ? "" : word,
    );
  }
  if (source === "image") {
    // Don't mistake another program's arguments (echo postgres -c ...) for a server launch.
    const end = words.findIndex((word) => word === "--" || (inShell && word.startsWith("#")));
    if (end !== -1) words = words.slice(0, end);
    if (inShell && words[0] === "exec") words = words.slice(1);
    if (inShell && words[0]?.startsWith("-")) return [];
    if (/(?:^|\/)docker-entrypoint[.]sh$/u.test(words[0] ?? "")) words = words.slice(1);
  }
  // Options alone go to the server that the image's own entrypoint starts.
  if (words[0]?.startsWith("-") === true) return words;
  const server = words.findIndex((word) => /^(?:[^=]*\/)?postgres$/u.test(word));
  return server === -1 || (source === "image" && server !== 0) ? [] : words.slice(server + 1);
};

const serverSettings = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.flatMap((token, index) => {
    if (!(token === "-c" ? args[index + 1] : token)?.includes("=")) return [];
    const setting = postgresSettingOf(token, args[index + 1]);
    return setting === undefined || setting.name === "" ? [] : [`${setting.name}=${setting.value}`];
  });

export const postgresImageSettings = (command: ReadonlyArray<string>) =>
  serverSettings(serverArgs(command, "image"));

/** What the server gets as `-c name=value`, however the service sets it. The last one of a name counts. */
export const postgresServerSettings = (service: ServiceConfig, configFile: string): ReadonlyArray<string> => {
  if (service.command !== undefined || service.entrypoint !== undefined)
    return serverSettings([...serverArgs(service.entrypoint), ...serverArgs(service.command)]);
  return serverSettings([
    ...((service.configFiles?.server?.length ?? 0) > 0 ? ["-c", `config_file=${configFile}`] : []),
    ...postgresConfArgs(service.conf),
    ...(service.extraArgs ?? []),
  ]);
};
