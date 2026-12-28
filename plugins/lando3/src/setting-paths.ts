import type { Lando3Path } from "./contract.ts";

/** Any one key. Where only one side of a pair has it, every key fits. */
export const ANY = "*";

/** A service's settings with another name in Lando 4, and where each can go. */
const SERVICE_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  "app-mount": ["appMount"],
  app_mount: ["appMount"],
  appmount: ["appMount"],
  authentication: ["cnf", "build.artifact"],
  backends: ["backend"],
  // Before the build hooks, which run at `build.app` only in a service without the app mounted.
  run_as_root_internal: ["build.app"],
  run_as_root: ["build.app"],
  run_internal: ["build.app"],
  run: ["build.app"],
  build_as_root_internal: ["build.artifact", "build.app"],
  build_as_root: ["build.artifact", "build.app"],
  build_internal: ["build.prepare", "build.app"],
  build: ["build.prepare", "build.app"],
  certs: ["tls.cert"],
  composer: ["composer.packages"],
  composer_version: ["composer.version"],
  "config.database": ["configFiles.server"],
  config: ["configFiles", "mounts"],
  core: ["cores"],
  db_client: ["dbClient"],
  // The variable a server reads its port from.
  environment: ["port"],
  "healthcheck.cmd": ["readiness.command"],
  "healthcheck.delay": ["readiness.intervalSeconds"],
  "healthcheck.retry": ["readiness.retries"],
  healthcheck: ["readiness"],
  hogfrom: ["mailFrom"],
  image: ["build"],
  maxMessages: ["environment.MP_MAX_MESSAGES"],
  mem: ["command", "environment"],
  meUser: ["user"],
  mount: ["mounts", "storage"],
  "overrides.environment": ["port"],
  password: ["creds.password"],
  path: ["environment.PATH"],
  "persistent-storage": ["storage"],
  portforward: ["ports"],
  ports: ["endpoints"],
  "scanner.retry": ["scanner.retries"],
  "scanner.timeout": ["scanner.timeoutMs"],
  security: ["tls"],
  sendFrom: ["mailFrom"],
  ssl: ["tls.cert", "endpoints"],
  volumes: ["appMount", "mounts", "storage"],
  "xdebug.client_port": ["environment.XDEBUG_CONFIG"],
};

/** Every Lando 3 setting with another path in Lando 4. The first pair that fits is the closest. */
const SETTINGS: readonly (readonly [lando3: Lando3Path, lando4: Lando3Path])[] = Object.entries({
  compose: ["includes"],
  config: ["recipe.options"],
  env_file: ["serviceDefaults.env_file"],
  excludes: ["services.*.appMount.excludes", "services.*.appMount.includes"],
  "proxy.*": ["services.*.routes"],
  proxy: ["router.enabled"],
  "tooling.*.options": ["tooling.*.flags"],
  "tooling.*.positionals": ["tooling.*.args"],
  // The settings of a Compose service.
  "services.*.overrides": ["services.*"],
  "services.*.services": ["services.*"],
  ...Object.fromEntries(
    Object.entries(SERVICE_SETTINGS).map(([from, to]) => [
      `services.*.${from}`,
      to.map((path) => `services.*.${path}`),
    ]),
  ),
}).flatMap(([from, to]) => to.map((path) => [from.split("."), path.split(".")] as const));

/** The path under the other side of a pair, when it is at or below this side, or part of the way to it. */
const across = (path: Lando3Path, from: Lando3Path, to: Lando3Path): Lando3Path | undefined => {
  if (!from.slice(0, path.length).every((key, index) => key === ANY || key === path[index])) return undefined;
  const name = from[1] === ANY && path.length > 1 ? path[1] : undefined;
  return [...to.map((key) => (key === ANY && name !== undefined ? name : key)), ...path.slice(from.length)];
};

export interface ConvertedPlace {
  readonly path: Lando3Path;
  /** How many leading keys of the Lando 3 path name the setting that moved. */
  readonly depth: number;
}

/** Only `PORT` becomes the port. The entries of a list have numbers, and any of them can be it. */
const isOtherVariable = (path: Lando3Path, from: Lando3Path, to: Lando3Path): boolean => {
  const variable = path[from.length];
  return (
    from.at(-1) === "environment" &&
    to.at(-1) === "port" &&
    typeof variable === "string" &&
    variable !== "PORT"
  );
};

/** The other places a Lando 3 setting can have in the converted file, closest first. */
export const convertedPlaces = (path: Lando3Path): readonly ConvertedPlace[] =>
  SETTINGS.flatMap(([from, to]) => {
    if (isOtherVariable(path, from, to)) return [];
    const isWhole = path.length >= from.length || (path.length === from.length - 1 && from.at(-1) === ANY);
    const place = isWhole ? across(path, from, to) : undefined;
    return place === undefined ? [] : [{ path: place, depth: Math.min(path.length, from.length) }];
  });

/** The Lando 3 settings that can have given a converted one, closest first. */
export const lando3Sources = (path: Lando3Path): readonly Lando3Path[] => {
  // A whole service or task is under its own name in both versions.
  if ((path[0] === "services" || path[0] === "tooling") && path.length <= 2) return [path];
  /** A Compose service's own sections hold settings under the names Lando 4 uses. */
  const sources = (isSection: boolean): readonly Lando3Path[] =>
    SETTINGS.flatMap(([from, to]) => {
      const source = (to.length === 2 && to[1] === ANY) === isSection ? across(path, to, from) : undefined;
      return source === undefined ? [] : [source];
    });
  return [...sources(true), path, ...sources(false)];
};
