/**
 * Every default of a Lando 3 service type or recipe that an app can notice, and what conversion does about it.
 *
 * The Lando 4 side is read from a real plan, so a Lando 4 default that changes fails here. Whoever changes it
 * then decides again whether conversion has to write the Lando 3 value or mention the difference.
 */
import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileService, PathsService } from "@lando/core/services";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Layer } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { withCwd } from "../_support/temp-cwd.ts";

/** What becomes of the Lando 3 value in a converted app. */
type Outcome = "same" | `${"written" | "noted" | "guide" | "no note"}: ${string}`;
type Fact = (plan: ServicePlan) => unknown;
type Row = readonly [setting: string, read: Fact, lando3: string, lando4: unknown, outcome: Outcome];

const env =
  (...names: readonly string[]): Fact =>
  ({ environment }) =>
    names.map((name) => environment[name] ?? "unset").join(" ");
const command = ({ command }: ServicePlan) => [command ?? []].flat().join(" ");
const listens: Fact = ({ endpoints }) =>
  endpoints
    .map((endpoint) => ("port" in endpoint ? `${endpoint.protocol}:${endpoint.port}` : endpoint.protocol))
    .join(" ");
const published: Fact = ({ endpoints }) => endpoints.some(({ kind }) => kind !== "internal");
const webroot: Fact = ({ documentRoot }) => documentRoot;
const ini =
  (setting: string): Fact =>
  (plan) =>
    new RegExp(`'${setting} = ([^']+)'`, "u").exec(JSON.stringify(plan))?.[1] ?? "PHP's own";
const apache =
  (directive: string): Fact =>
  (plan) =>
    new RegExp(`<Directory "/app">.*? ${directive} (.+?) -c`, "su").exec(command(plan))?.[1];
const idles: Fact = (plan) => /setInterval|tail -f/u.test(command(plan));
const home: Fact = (plan) =>
  plan.home !== undefined && "target" in plan.home ? plan.home.target : "not kept";

const NOT_PUBLISHED: Row = ["published to the computer", published, "no", false, "same"];
const WEB_NOT_PUBLISHED: Row = [
  "published to the computer",
  published,
  "a random port on 127.0.0.1",
  false,
  "no note: it changed at each start, and Lando 4 gives the service an address",
];
const PATH_WRITTEN = "written: environment, when the app runs commands in the service";
const serverRows = (port: number): readonly Row[] => [
  [
    "port",
    listens,
    "80",
    `http:${port}`,
    "written: port, when a route, portforward, port 80, or another service reaches it",
  ],
  ["command", idles, "none, the container idles", true, "same"],
  WEB_NOT_PUBLISHED,
];
const webRows: readonly Row[] = [
  ["port", listens, "80", "http:80 https:443", "same"],
  ["web root", webroot, "/app", "/app", "same"],
  WEB_NOT_PUBLISHED,
];

const SERVICES: Readonly<Record<string, readonly Row[]>> = {
  "php:8.4": [
    ...webRows,
    ["web server", (plan) => command(plan).includes("apache2"), "Apache", true, "same"],
    [".htaccess files", apache("AllowOverride"), "read", "None", "written: allowOverride"],
    [
      "folder without an index file",
      apache("Options"),
      "listed",
      "-Indexes +FollowSymLinks",
      "guide: an error",
    ],
    ["memory_limit", ini("memory_limit"), "1G", "1G", "same"],
    ["max_execution_time", ini("max_execution_time"), "90", "90", "same"],
    ["max_input_vars", ini("max_input_vars"), "10000", "10000", "same"],
    ["output_buffering", ini("output_buffering"), "4096", "4096", "same"],
    ["short_open_tag", ini("short_open_tag"), "Off", "Off", "same"],
    ["request_order", ini("request_order"), "GP", "GP", "same"],
    [
      "error_reporting",
      ini("error_reporting"),
      "E_ALL & ~E_DEPRECATED",
      "PHP's own",
      "guide: deprecation notices show",
    ],
    ["upload_max_filesize", ini("upload_max_filesize"), "100M", "100M", "same"],
    ["post_max_size", ini("post_max_size"), "100M", "128M", "no note: larger, so nothing that worked fails"],
    ["max_input_time", ini("max_input_time"), "900", "PHP's own", "no note: PHP's own has no limit"],
    ["html_errors", ini("html_errors"), "Off", "PHP's own", "no note: only how an error looks"],
    ["realpath_cache_size", ini("realpath_cache_size"), "800K", "PHP's own", "no note: only speed"],
    ["sendmail_path", ini("sendmail_path"), "/bin/true", "PHP's own", "guide: mail is no longer thrown away"],
    ["PATH", env("PATH"), "/app/vendor/bin first", "unset", PATH_WRITTEN],
    [
      "Composer variables",
      env("COMPOSER_ALLOW_SUPERUSER", "COMPOSER_MEMORY_LIMIT"),
      "1 -1",
      "unset unset",
      "guide: not set",
    ],
    ["Xdebug", env("XDEBUG_MODE"), "off", "unset", "same"],
  ],
  "node:24": [
    ...serverRows(3000),
    ["PORT", env("PORT"), "unset", "3000", "written: port, which PORT follows"],
    ["PATH", env("PATH"), "/app/node_modules/.bin first", "unset", PATH_WRITTEN],
    [
      "node_modules",
      ({ mounts }) => mounts.some(({ target }) => target === "/app/node_modules"),
      "in the project",
      true,
      "noted: when a command runs and nothing installs packages",
    ],
    ["home", home, "/var/www", "/root", "noted: when a command names /var/www"],
  ],
  "python:3.12": serverRows(8000),
  "ruby:3.3": serverRows(3000),
  "go:1.23": serverRows(8080),
  "dotnet:9.0": serverRows(5000),
  apache: [
    ...webRows,
    [".htaccess files", apache("AllowOverride"), "read", "None", "written: allowOverride"],
    [
      "folder without an index file",
      apache("Options"),
      "listed",
      "-Indexes +FollowSymLinks",
      "guide: an error",
    ],
  ],
  nginx: [
    ["port", listens, "80", "http:80", "same"],
    ["web root", webroot, "/app", "/app", "same"],
    WEB_NOT_PUBLISHED,
    [
      "folder without an index file",
      (plan) => command(plan).includes("autoindex"),
      "listed",
      false,
      "guide: an error",
    ],
  ],
  "tomcat:10": [
    ["port", listens, "80", "http:8080", "written: routes and ports follow the server"],
    ["web root", webroot, "/app/webapps/ROOT", "/app", "written: webroot, and noted for other webapps"],
    WEB_NOT_PUBLISHED,
  ],
  "mysql:8.0": [
    ["port", listens, "3306", "tcp:3306", "same"],
    [
      "login",
      env("MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE"),
      "mysql mysql database",
      "lando lando app",
      "written: creds",
    ],
    [
      "root password",
      env("MYSQL_ROOT_PASSWORD"),
      "empty",
      "lando",
      "noted: Lando 4 has no empty root password",
    ],
    NOT_PUBLISHED,
  ],
  "mariadb:11.4": [
    ["port", listens, "3306", "tcp:3306", "same"],
    [
      "login",
      env("MARIADB_USER", "MARIADB_PASSWORD", "MARIADB_DATABASE"),
      "mariadb mariadb database",
      "lando lando app",
      "written: creds",
    ],
    [
      "root password",
      env("MARIADB_ROOT_PASSWORD"),
      "empty",
      "lando",
      "noted: Lando 4 has no empty root password",
    ],
    NOT_PUBLISHED,
  ],
  "postgres:18": [
    ["port", listens, "5432", "tcp:5432", "same"],
    [
      "login",
      env("POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"),
      "postgres, empty, database",
      "lando lando app",
      "written: creds",
    ],
    ["password check", env("POSTGRES_HOST_AUTH_METHOD"), "none", "unset", "written: environment, trust"],
    NOT_PUBLISHED,
  ],
  "mongodb:7": [
    ["port", listens, "27017", "tcp:27017", "same"],
    [
      "login",
      env("MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD"),
      "none",
      "lando lando",
      "noted: Lando 4 always has a login",
    ],
    NOT_PUBLISHED,
  ],
  mssql: [
    ["port", listens, "1433", "tcp:1433", "same"],
    ["login", env("MSSQL_SA_PASSWORD"), "sa he11oTHERE", "Landolando1", "written: creds"],
    NOT_PUBLISHED,
  ],
  redis: [
    ["port", listens, "6379", "tcp:6379", "same"],
    ["persistence", command, "off", "redis-server --appendonly yes", "no note: keeps more than before"],
    NOT_PUBLISHED,
  ],
  memcached: [
    ["port", listens, "11211", "tcp:11211", "same"],
    ["memory", command, "64 MB", "memcached -p 11211", "same"],
    NOT_PUBLISHED,
  ],
  "solr:9": [
    ["port", listens, "8983", "http:8983", "same"],
    ["core", command, "lando", "solr-foreground -p 8983", "written: cores"],
    NOT_PUBLISHED,
  ],
  "elasticsearch:8": [
    ["port", listens, "9200", "tcp:9200", "same"],
    ["memory", env("ES_JAVA_OPTS"), "1025m", "-Xms512m -Xmx512m", "written: environment"],
    ["login", env("xpack.security.enabled"), "none", "false", "same"],
    NOT_PUBLISHED,
  ],
  varnish: [
    ["port", listens, "80", "http:80", "same"],
    [
      "backend",
      env("VARNISH_BACKEND_HOST", "VARNISH_BACKEND_PORT"),
      "appserver 80",
      "web 80",
      "written: backend",
    ],
    ["memory", (plan) => command(plan).includes("malloc,${VARNISH_SIZE:-64m}"), "64m", true, "same"],
    WEB_NOT_PUBLISHED,
  ],
  phpmyadmin: [
    ["port", listens, "80", "http:80", "same"],
    ["login", env("PMA_USER", "PMA_PASSWORD"), "root, empty", "lando lando", "written: creds"],
    [
      "upload limit",
      env("UPLOAD_LIMIT"),
      "none",
      "512M",
      "no note: Lando 3's value was not a number, so PHP ignored it",
    ],
    WEB_NOT_PUBLISHED,
  ],
  mailhog: [
    ["ports", listens, "1025 80", "tcp:1025 http:8025", "written: routes and ports follow the server"],
    WEB_NOT_PUBLISHED,
  ],
  mailpit: [
    ["ports", listens, "1025 80", "tcp:1025 http:8025", "written: routes and ports follow the server"],
    ["messages kept", env("MP_MAX_MESSAGES"), "500", "unset", "same"],
    WEB_NOT_PUBLISHED,
  ],
};

const planOf = async (type: string): Promise<ServicePlan> => {
  const app = await realpath(await mkdtemp(join(tmpdir(), "lando3-audit-")));
  const needs: Readonly<Record<string, string>> = {
    varnish: "    backend: web\n  web:\n    type: apache\n",
    phpmyadmin: "    hosts: [web]\n  web:\n    type: mysql:8.0\n",
  };
  await Bun.write(
    join(app, ".lando.yml"),
    `name: app\nruntime: 4\nservices:\n  a:\n    type: "${type}"\n${needs[type] ?? ""}`,
  );
  try {
    const plan = await withCwd(app, () =>
      Effect.runPromise(
        Effect.flatMap(LandofileService, (service) => service.discover).pipe(
          Effect.provide(TestLandofileServiceLayer.layer),
          Effect.flatMap((landofile) => planWithCapabilities(landofile, TestRuntimeProvider.capabilities)),
          Effect.provide(
            AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
          ),
          Effect.provide(PluginRegistryLayer.layer),
          Effect.provide(BunFileSystem.layer),
        ),
      ),
    );
    const service = plan.services[ServiceName.make("a")];
    if (service === undefined) throw new Error(`${type} was not planned`);
    return service;
  } finally {
    await rm(app, { recursive: true, force: true });
  }
};

test.each(Object.entries(SERVICES))(
  "the Lando 4 defaults of %s are the ones conversion knows",
  async (type, rows) => {
    const plan = await planOf(type);
    expect<unknown>(rows.map(([setting, read]) => [setting, read(plan)])).toEqual(
      rows.map(([setting, , , lando4]) => [setting, lando4]),
    );
  },
);

type RecipeRow = readonly [recipe: string, option: string, lando3: string, lando4: unknown, outcome: Outcome];
const OPTION = "written: recipe.options";
const VERSION = "written: recipe.options, or noted when Lando 4 has no such version";
const RECIPES: readonly RecipeRow[] = [
  ["lamp", "php", "7.4", "8.4", VERSION],
  ["lamp", "database", "mysql:5.7", "mariadb:11.4", VERSION],
  ["lamp", "webroot", ".", ".", "same"],
  ["lemp", "php", "8.3", "8.4", OPTION],
  ["laravel", "php", "8.3", "8.4", OPTION],
  ["laravel", "database", "mysql:5.7", "mariadb:11.4", VERSION],
  ["laravel", "webroot", ".", "public", OPTION],
  ["symfony", "php", "8.2", "8.4", OPTION],
  ["symfony", "database", "mysql:5.7", "postgres:16", VERSION],
  ["symfony", "webroot", ".", "public", OPTION],
  ["wordpress", "php", "7.4", "8.4", VERSION],
  ["backdrop", "php", "8.2", "8.4", OPTION],
  ["backdrop", "database", "mariadb:10.6", "mariadb:11.4", VERSION],
  ["backdrop", "webroot", ".", ".", "same"],
  ["joomla", "php", "7.4", "8.4", VERSION],
  ["joomla", "database", "mysql:5.7", "mariadb:11.4", VERSION],
  ["joomla", "webroot", ".", ".", "same"],
  ["drupal", "php", "8.3", "8.4", OPTION],
  ["drupal", "database", "mysql:8.0", "mariadb:11.4", OPTION],
  ["drupal", "webroot", ".", "web", OPTION],
  ["drupal", "webserver", "apache", "apache", "same"],
  ["mean", "node", "18", "lts", VERSION],
];

test("the Lando 4 recipe defaults are the ones conversion knows", async () => {
  const { recipeOptions } = await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {});
  expect<unknown>(
    RECIPES.map(([recipe, option]) => [recipe, option, recipeOptions.get(recipe)?.defaults[option]]),
  ).toEqual(RECIPES.map(([recipe, option, , lando4]) => [recipe, option, lando4]));
});
