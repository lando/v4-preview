/**
 * What a file already in Lando 4 form keeps, although Lando 3 would have changed it here.
 *
 * Lando 3 merged the files first and read the app from the result. Once an earlier file is converted, what
 * its author wrote can't always be told from what the recipe gave it, so conversion leaves it alone and says
 * what to compare.
 */
import { isServer, typeId } from "./catalog.ts";
import { isMailServer } from "./lando3-defaults.ts";
import { LANDO3_DEFAULT_PORT } from "./lower-listen-port.ts";
import { type V4Wire, asList, definesService, isRecipeExpression } from "./lowering-contract.ts";
import { type Report, list } from "./lowering-report.ts";
import { mapping } from "./recipe-layer-choices.ts";
import type { RecipePrefixFacts } from "./recipe-prefix-facts.ts";

/** The tasks and events that run in a service. */
const usersOf = ({ establishedEvents, tasks }: RecipePrefixFacts, name: string): readonly string[] => {
  const isNamed = (value: unknown): boolean =>
    value === name ||
    (Array.isArray(value) ? value.some(isNamed) : Object.values(mapping(value)).some(isNamed));
  return [
    ...[...tasks].flatMap(([task, settings]) => (isNamed(settings) ? [`tooling.${task}`] : [])),
    ...Object.entries(establishedEvents).flatMap(([event, steps]) =>
      isNamed(steps) ? [`events.${event}`] : [],
    ),
  ];
};

/** The variables an earlier file's author set, not conversion or a recipe. */
const ownVariables = (service: V4Wire | undefined): readonly string[] =>
  Object.entries(mapping(service?.environment)).flatMap(([key, value]) =>
    CONVERTED_VARIABLES.has(key) || isRecipeExpression(value) ? [] : [key],
  );
const CONVERTED_VARIABLES: ReadonlySet<string> = new Set([
  "ES_JAVA_OPTS",
  "MAIL_HOST",
  "MAIL_PORT",
  "PATH",
  "PHP_MEMORY_LIMIT",
  "POSTGRES_HOST_AUTH_METHOD",
]);
const assigns = (environment: unknown, key: string): boolean =>
  Array.isArray(environment)
    ? environment.some((entry) => String(entry).split("=")[0] === key)
    : Object.hasOwn(mapping(environment), key);

const isRecipeValue = (value: unknown): boolean => value === undefined || isRecipeExpression(value);

export const reviewEarlierFiles = ({
  authored,
  config,
  established,
  frontends,
  services,
  removed,
  isRecipeName,
  isWritten,
  newName,
  report,
}: {
  /** The Lando 3 files' own services. */
  readonly authored: V4Wire;
  /** Their recipe config. */
  readonly config: V4Wire;
  readonly established: RecipePrefixFacts | undefined;
  /** The nginx services of the recipe as this file sets it. */
  readonly frontends: readonly string[];
  /** What the converted file writes about each service. */
  readonly services: ReadonlyMap<string, V4Wire>;
  readonly removed: ReadonlySet<string>;
  readonly isRecipeName: (name: string) => boolean;
  readonly isWritten: (path: readonly string[]) => boolean;
  readonly newName: (legacy: string) => string;
  readonly report: Report;
}): void => {
  if (established === undefined) return;
  const surviving = new Map(established.services);
  for (const [name, patch] of services) surviving.set(name, { ...surviving.get(name), ...patch });
  for (const name of removed) surviving.delete(name);
  const frontendsOf = (name: string) =>
    [...surviving].flatMap(([service, { backend }]) => (backend === name ? [service] : []));
  const adminsOf = () =>
    [...surviving].flatMap(([service, { type }]) =>
      typeId(type) === "phpmyadmin" ? [`services.${service}`] : [],
    );
  const unique = (names: readonly string[]) => list([...new Set(names)]);
  for (const [legacy, service] of Object.entries(authored)) {
    const name = newName(legacy);
    const below = established.services.get(name);
    const backend = below?.backend;
    if (removed.has(name) && typeId(below?.type) === "varnish" && typeof backend === "string") {
      const server = surviving.get(backend);
      if (
        isServer(server?.type) &&
        server?.port === LANDO3_DEFAULT_PORT &&
        services.get(backend)?.port === undefined &&
        frontendsOf(backend).length === 0 &&
        server.routes === undefined &&
        established.ownRoutes[backend] === undefined &&
        server.ports === undefined
      )
        report(
          "needs-review",
          ["services", legacy],
          `An earlier file keeps services.${backend}.port at 80. Conversion may have set it only because ${name} used ${backend} as its Varnish backend.`,
          `If nothing else needs port 80, remove services.${backend}.port from that file to use the server's default.`,
        );
    }
    if (removed.has(name) && below !== undefined) {
      const host = mapping(below.environment).MAIL_HOST;
      if (typeof host === "string" && isMailServer(surviving.get(host) ?? {}))
        report(
          "needs-review",
          ["services", legacy],
          `Removing ${name} also removes the MAIL_HOST setting that connects it to ${host}.`,
          `If another file brings ${name} back, restore MAIL_HOST and MAIL_PORT in services.${name}.environment and list it in services.${host}.mailFrom if it uses a Lando PHP image.`,
        );
    }
    if ((service === null || service === false) && below !== undefined && isRecipeName(name)) {
      const kept = [
        `services.${name}`,
        ...frontendsOf(name).map((frontend) => `services.${frontend}`),
        ...(name === "database" && established.recipeId !== undefined ? ["recipe.options.database"] : []),
        ...(name === "database" ? adminsOf() : []),
      ];
      const [frontend] = frontendsOf(name);
      report(
        "needs-review",
        ["services", legacy],
        `In Lando 3 this undid what earlier files set for ${name} and left the recipe's. Here ${list(kept)} ${kept.length === 1 ? "stays as an earlier file has it" : "stay as an earlier file has them"}.`,
        `Remove from that file what the app doesn't need.${
          frontend !== undefined
            ? ` Without services.${frontend}, addresses go under services.${name}.routes.`
            : below.via === "cli"
              ? ` If the recipe had a web server, set via on services.${name} again, which adds services.${frontends[0] ?? `${name}-nginx`} for the addresses.`
              : ""
        }`,
      );
    }
    const [, base] = /^(.+)_nginx$/u.exec(legacy) ?? [];
    const [frontend] = base === undefined ? [] : (established.nginxFrontends.get(base) ?? []);
    const users = frontend === undefined ? [] : usersOf(established, frontend);
    if (frontend !== undefined && definesService(mapping(service)))
      report(
        "needs-review",
        ["services", legacy, "type"],
        `Lando 3 had one service here. In Lando 4 services.${legacy} is a second one beside services.${frontend}, which has what an earlier file set for it.`,
        `Move what services.${legacy} needs from services.${frontend}${
          users.length === 0 ? "" : `, and check which one ${users.join(", ")} should use`
        }.`,
      );
    if (mapping(service).command !== undefined && below?.command !== undefined && !isRecipeName(name))
      report(
        "needs-review",
        ["services", legacy, "command"],
        `If an earlier file set the command of ${name} under overrides, that won over this in Lando 3. An earlier file already in Lando 4 form doesn't show whether it did.`,
        `Then remove services.${name}.command from the converted file.`,
      );
    const ranInFrontend = frontendsOf(name).flatMap((held) => usersOf(established, held));
    if (mapping(service).via !== undefined && ranInFrontend.length > 0)
      report(
        "needs-review",
        ["services", legacy, "via"],
        `${unique(ranInFrontend)} in an earlier file still use the web server that file had for ${name}, services.${frontendsOf(name).join(", services.")}. In Lando 3 this setting replaced it.`,
        "Check them, or remove them if nothing needs them.",
      );
    const hook = mapping(service).build !== undefined ? ["services", legacy, "build"] : ["config", "build"];
    if (
      mapping(below?.build).app !== undefined &&
      mapping(services.get(name)?.build).app !== undefined &&
      (services.get(name)?.appMount ?? below?.appMount) === false &&
      isWritten(hook) &&
      (hook[0] === "services" || legacy === "appserver")
    )
      report(
        "needs-review",
        hook,
        `Lando 3 ran build steps before run steps. The app isn't mounted in ${name}, so services.${name}.build.app has both, and the ones of an earlier file run first.`,
        "Change their order if these have to run before those.",
      );
    const { environment } = mapping(mapping(service).overrides);
    if (environment !== undefined && ownVariables(below).some((key) => !assigns(environment, key)))
      report(
        "needs-review",
        ["services", legacy, "overrides", "environment"],
        Array.isArray(environment)
          ? `If an earlier file wrote its environment as a mapping, this list replaced it in Lando 3. In Lando 4 services.${name}.environment has both.`
          : `If an earlier file wrote its environment as a list, Lando 3 ignored this mapping. In Lando 4 services.${name}.environment has both.`,
        "Remove from the earlier file what the app doesn't need.",
      );
  }
  for (const [name, { type, backend }] of services) {
    if (typeId(type) !== "nginx" || typeof backend !== "string" || established.services.has(name)) continue;
    const below = established.services.get(backend) ?? {};
    const kept = ["command", "mounts", "port"].filter(
      (key) => below[key] !== undefined && !(key === "port" && below[key] === LANDO3_DEFAULT_PORT),
    );
    if (kept.length > 0)
      report(
        "needs-review",
        isWritten(["config", "via"]) ? ["config", "via"] : ["services", backend],
        `An earlier file set ${kept.map((key) => `services.${backend}.${key}`).join(" and ")}, and services.${name} doesn't have ${kept.length === 1 ? "it" : "them"}.`,
        `Move to services.${name}.mounts what nginx needs, and remove the rest.`,
      );
  }
  if (
    established.recipeId === undefined &&
    isWritten(["recipe"]) &&
    typeId(established.services.get("database")?.type) === "compose"
  )
    report(
      "needs-review",
      ["recipe"],
      "In Lando 3 this recipe gave services.database its type, login, and port, unless an earlier file set type: compose there. An earlier file already in Lando 4 form doesn't show whether it did, so the service stays type: compose.",
      `If it didn't, set the type in services.database and recipe.options.database, and dbClient in services.${newName("appserver")}.${
        adminsOf().length === 0 ? "" : ` Check the login in ${unique(adminsOf())} too.`
      }`,
    );
  const database = established.services.get("database");
  if (
    established.recipeId === undefined &&
    isWritten(["recipe"]) &&
    !isWritten(["services", "database", "portforward"]) &&
    database !== undefined &&
    typeId(database.type) !== "compose"
  )
    report(
      "needs-review",
      ["recipe"],
      "In Lando 3 this recipe published the port of services.database, unless an earlier file set portforward: false. An earlier file already in Lando 4 form doesn't show whether it did, so the port is published.",
      "If it did, set services.database.ports to !override with only the ports the app needs.",
    );
  const name = newName("appserver");
  const below = established.services.get(name);
  if (below === undefined) return;
  if (config.via !== undefined && established.recipeId !== undefined)
    report(
      "needs-review",
      ["config", "via"],
      `An earlier file is already in Lando 4 form, so this changes only what the recipe makes. If that file set via under services.${name}, it won over this in Lando 3. Routes it added for another web server don't move.`,
      `Check ${unique([`services.${name}`, ...[...frontends, ...frontendsOf(name)].flatMap((frontend) => [`services.${frontend}`, ...usersOf(established, frontend)])])}.`,
    );
  const command = [
    ["config", "command"],
    ["services", "appserver", "command"],
  ].find((path) => isWritten(path));
  if (command !== undefined && established.recipeId === "mean" && typeId(below.type) !== "node")
    report(
      "needs-review",
      command,
      `Lando 3 ran npm install before a MEAN app's command when config set no build. An earlier file runs ${name} as ${typeId(below.type)}, so nothing does here.`,
      `If the command needs it, add npm install under services.${name}.build.prepare.`,
    );
  const [install] = asList(mapping(below.build).prepare);
  if (config.build !== undefined && mapping(install).run === "npm install")
    report(
      "needs-review",
      ["config", "build"],
      `In Lando 3 this replaced npm install, which the recipe ran when no file set build. An earlier file already has it under services.${name}.build.`,
      "Remove it from that file if the app installs its packages here.",
    );
  else if (
    config.build !== undefined &&
    asList(mapping(below.build).prepare).some((step) => !asList(config.build).includes(mapping(step).run))
  )
    report(
      "needs-review",
      ["config", "build"],
      `Lando 3 ran these before the build steps of ${name}. An earlier file has steps under services.${name}.build.prepare, and they run first here.`,
      "Change their order if these have to run before those.",
    );
  if (
    mapping(authored.appserver).composer_version !== undefined &&
    established.recipeId !== undefined &&
    established.composerVersion !== undefined
  )
    report(
      "needs-review",
      ["services", "appserver", "composer_version"],
      `This sets Composer for ${name} only. An earlier file's recipe.options.composer stays, and also decides whether the app has the recipe's Composer tasks, such as tooling.create-project.`,
      "Change recipe.options.composer in that file if they should follow.",
    );
  if (
    (config.composer ?? mapping(authored.appserver).composer) !== undefined &&
    mapping(authored.appserver).composer_version === undefined &&
    below.composer === false
  )
    report(
      "needs-review",
      config.composer === undefined ? ["services", "appserver", "composer"] : ["config", "composer"],
      `An earlier file turns Composer off for ${name}, so Lando 3 installed none of these packages. Here services.${name}.composer turns it on again.`,
      `Remove services.${name}.composer from the converted file if Composer should stay off.`,
    );
  if (typeof mapping(authored.appserver).composer_version === "string" && below.composer === false)
    report(
      "needs-review",
      ["services", "appserver", "composer_version"],
      `This turns Composer on again for ${name}. The packages an earlier file listed while it was off are not in the converted file.`,
      `If there were any, list them under services.${name}.composer.packages.`,
    );
  if (config.composer_version === false && mapping(below.composer).packages !== undefined)
    report(
      "needs-review",
      ["config", "composer_version"],
      `An earlier file gives ${name} Composer packages in services.${name}.composer, and this turns Composer off.`,
      "Remove this setting if the app needs them.",
    );
  const { type: databaseType } = mapping(established.services.get("database"));
  if (config.database !== undefined && established.recipeId !== undefined && !isRecipeValue(databaseType))
    report(
      "needs-review",
      ["config", "database"],
      "If an earlier file set services.database.type, that won over this in Lando 3. An earlier file already in Lando 4 form doesn't show whether it did.",
      `Then remove this setting and what the converted file sets for ${unique([
        "services.database",
        "recipe.options.database",
        ...adminsOf(),
      ])}.`,
    );
  if (
    config.composer_version !== undefined &&
    config.composer_version !== below.composer &&
    established.recipeId !== undefined &&
    !isRecipeValue(below.composer)
  )
    report(
      "needs-review",
      ["config", "composer_version"],
      below.composer === false
        ? `An earlier file turns Composer off for ${name}. If it does so under services.${name}, that won over this in Lando 3.`
        : `If an earlier file set composer_version under services.${name}, that won over this in Lando 3. An earlier file already in Lando 4 form doesn't show whether it did.`,
      `Then remove this setting, services.${name}.composer, and the recipe's Composer tasks, such as tooling.create-project, from the converted file.`,
    );
};
