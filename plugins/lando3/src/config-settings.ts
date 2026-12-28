/**
 * Lando 3 recipe `config` keys as the settings Lando 3 made of them.
 *
 * A Lando 3 recipe built `services`, `tooling`, and `proxy` from its `config` and merged the app's own
 * sections over them. A key that is an option of the Lando 4 recipe stays one. The rest rejoin the
 * legacy document here, under what the author wrote, and convert like any other setting. The merged
 * values keep their authored locations, so diagnostics point at `config`.
 */
import { posix } from "node:path";
import { landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { isServer } from "./catalog.ts";
import { recipePhpVersion } from "./composer-version.ts";
import type { Lando3TranslatorPorts, LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { recipeSetting } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { establishedRecipe } from "./established-recipe.ts";
import { type AppRecipe, LANDO3_RECIPES, UNKNOWN_LAMP } from "./lando3-defaults.ts";
import { equal } from "./layer-delta-values.ts";
import { mergeValue, mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { type VersionChange, narrowedVersionNote, versionNote } from "./lower-catalog-version.ts";
import { keptPort, lando3ReachedPort } from "./lower-listen-port.ts";
import { routedPorts } from "./lower-proxy.ts";
import { type V4Wire, hasOwnImage } from "./lowering-contract.ts";
import type { SourceMoves } from "./output-layout.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { classifyRecipe, configOption } from "./recipe-options.ts";
import { serviceVersionChanges, settleVersions } from "./recipe-versions.ts";

interface Setting {
  readonly path: readonly string[];
  /** `undefined` when Lando 3 made nothing of the value. */
  readonly as?: (value: MergedLegacyValue) => MergedLegacyValue | undefined;
}
/** Something Lando 3 did with a key that Lando 4 has no setting for. */
interface Lost {
  readonly message: string;
  /** The app's own value decides some of them. */
  readonly remediation: string | ((value: unknown) => string);
  /** What to say about `false`, where that told Lando 3 not to do it. */
  readonly unwanted?: Note;
}
interface Note {
  readonly message: string;
  readonly remediation: string;
}
type ConfigKeys = Readonly<Record<string, Setting | Lost>>;

const isEmpty = (value: MergedLegacyValue): boolean =>
  (value.kind === "scalar" && value.value === null) ||
  (value.kind === "sequence" && value.items.length === 0) ||
  (value.kind === "mapping" && value.entries.size === 0);
const locationsOf = (value: MergedLegacyValue) => occurrencesAt(value, []);

const mappingOf = (
  entries: Readonly<Record<string, MergedLegacyValue>>,
  source: MergedLegacyValue,
): MergedLegacyValue => ({
  kind: "mapping",
  entries: new Map(Object.entries(entries)),
  occurrences: locationsOf(source),
});

const scalarAt = (value: string | number | boolean, winner: LegacyOccurrence): MergedLegacyValue => ({
  kind: "scalar",
  value,
  winner,
  history: [],
});

const nested = (path: readonly string[], value: MergedLegacyValue): MergedLegacyValue =>
  path.reduceRight<MergedLegacyValue>((child, key) => mappingOf({ [key]: child }, value), value);

/** Lando 3 read `composer` as a map of packages and made nothing of any other value. */
const composerPackages = (value: MergedLegacyValue): MergedLegacyValue | undefined =>
  value.kind === "mapping" ? value : undefined;

const cacheService = (value: MergedLegacyValue): MergedLegacyValue | undefined => {
  const cache = String(mergedToPlain(value));
  const type = ["redis", "memcached"].find((id) => cache.includes(id));
  const winner = locationsOf(value).at(-1);
  if (type === undefined || winner === undefined) return undefined;
  const version = cache.includes(":") ? `:${cache.split(":").at(-1)}` : "";
  return mappingOf(
    {
      type: scalarAt(`${type}${version}`, winner),
      portforward: scalarAt(true, winner),
      ...(type === "redis" ? { persist: scalarAt(true, winner) } : {}),
    },
    value,
  );
};

const to = (path: string, as?: Setting["as"]): Setting => ({
  path: path.split("."),
  ...(as === undefined ? {} : { as }),
});
const notInstalled = (tool: string): Lost => ({
  message: `Lando 3 installed the ${tool} version this names. The Lando 4 recipe does not read it.`,
  remediation: `If you need that ${tool} version, install it with a build step on services.appserver.`,
});

const optional = (tool: string): Lost => ({
  ...notInstalled(tool),
  unwanted: {
    message: `This told Lando 3 not to install ${tool}, so nothing is lost.`,
    remediation: "No action is needed.",
  },
});

const SHARED: ConfigKeys = {
  database: to("services.database.type"),
  "config.database": to("services.database.config.database"),
  services: to("services"),
  tooling: to("tooling"),
  defaultFiles: {
    message: "Lando 3 used this to pick which of its own default config files to mount. Lando 4 has none.",
    remediation: "Mount the config file you need on the service, for example with mounts.",
  },
};
const PHP: ConfigKeys = {
  ...SHARED,
  build_root: to("services.appserver.build_as_root_internal"),
  build: to("services.appserver.build_internal"),
  run_root: to("services.appserver.run_as_root_internal"),
  composer: to("services.appserver.composer", composerPackages),
  via: to("services.appserver.via"),
  xdebug: to("services.appserver.xdebug"),
  webroot: to("services.appserver.webroot"),
  "config.php": to("services.appserver.config.php"),
  "config.server": to("services.appserver.config.server"),
  "config.vhosts": to("services.appserver.config.vhosts"),
  proxy: to("proxy"),
  proxyService: {
    message:
      "Lando 3 used this to pick the service its default URL reached. Lando 4 routes to the web service.",
    remediation: "To serve another service, give it a route under services.<name>.routes.",
  },
};
const DRUPAL: ConfigKeys = {
  ...PHP,
  drush_uri: to("services.appserver.overrides.environment.DRUSH_OPTIONS_URI"),
};
const lando3Drush = (command: string): Note => ({
  message: "Lando 3 installed Drush 8 for this app. Lando 4 runs the project's own, vendor/bin/drush.",
  remediation: `If the project has none, start the app and run ${command}`,
});
/** The command that adds the Drush version `config` names, or the last Drush 8, which Lando 3 installed. */
const installDrush = (named?: unknown): string => {
  const text = String(named);
  // Drush before 8.3.3 is a syntax error on PHP 8, and Composer reads a lone 8 as 8.0.0.
  const isTooOld = /^v?(?:[0-7](?:\.[\d.]+)?|8(?:\.[0-2](?:\.\d+)?|\.3(?:\.[0-2])?)?)$/u.test(text);
  const version = /^[\w.^~<>=|*, -]*\d[\w.^~<>=|*, -]*$/u.test(text) && !isTooOld ? text : "~8.5";
  const requirement = `drush/drush:${version}`;
  const quoted = /[^\w./:~-]/u.test(requirement) ? `"${requirement}"` : requirement;
  // Composer refuses the packages these need, because of their security advisories.
  return Number(/\d+/u.exec(version)?.[0]) > 10
    ? `lando composer require ${quoted}.`
    : `lando composer require --no-security-blocking ${quoted}. Without that flag, Composer refuses the old packages this Drush needs.`;
};
const DRUSH: Lost = {
  message:
    "Lando 3 installed the Drush version this names. Lando 4 runs the project's own, vendor/bin/drush.",
  remediation: (value) => `If the project has none, start the app and run ${installDrush(value)}`,
  unwanted: {
    message: "This told Lando 3 not to install Drush, so nothing is lost.",
    remediation: "No action is needed.",
  },
};
/** Drupal 8 converts only once the site is on 9.4 or later, where the version it named may not run. */
const DRUPAL8_DRUSH = "lando composer require drush/drush.";
const DRUPAL_CONSOLE: Lost = {
  message: "Lando 3 used this to install Drupal Console. Lando 4 has no setting for it.",
  remediation: "If the app still uses it, add drupal/console to the project with Composer.",
  unwanted: {
    message: "This told Lando 3 not to install Drupal Console, so nothing is lost.",
    remediation: "No action is needed.",
  },
};
const CACHE: ConfigKeys = { cache: to("services.cache", cacheService) };

/** Every `config` key each Lando 3 recipe read, besides the ones that are Lando 4 recipe options. */
const CONFIG_KEYS: Readonly<Record<string, ConfigKeys>> = {
  lamp: PHP,
  lemp: PHP,
  joomla: PHP,
  laravel: { ...PHP, ...CACHE },
  symfony: { ...PHP, ...CACHE },
  wordpress: { ...PHP, version: notInstalled("WP-CLI") },
  backdrop: {
    ...PHP,
    bee: optional("Bee"),
    drush: optional("Drush"),
    backdrush: optional("Backdrush"),
  },
  drupal7: { ...DRUPAL, drush: DRUSH },
  drupal8: {
    ...DRUPAL,
    drush: { ...DRUSH, remediation: lando3Drush(DRUPAL8_DRUSH).remediation },
    drupal: DRUPAL_CONSOLE,
  },
  drupal9: DRUPAL,
  drupal10: DRUPAL,
  drupal: DRUPAL,
  // Only some of these recipes read the last two.
  [UNKNOWN_LAMP]: {
    ...DRUPAL,
    drush: {
      ...DRUSH,
      message:
        "Lando 4 doesn't install the Drush version this names. It runs the project's own, vendor/bin/drush.",
      unwanted: {
        message: "Lando 4 doesn't install Drush, so nothing is lost.",
        remediation: "No action is needed.",
      },
    },
    drupal: {
      ...DRUPAL_CONSOLE,
      message: "Lando 4 has no setting to install Drupal Console.",
      unwanted: {
        message: "Lando 4 doesn't install Drupal Console, so nothing is lost.",
        remediation: "No action is needed.",
      },
    },
  },
  mean: {
    ...SHARED,
    build: to("services.appserver.build_internal"),
    command: to("services.appserver.command"),
    globals: to("services.appserver.globals"),
    port: to("services.appserver.port"),
    ssl: to("services.appserver.ssl"),
  },
};

const unused = (lando3Id: string, path: readonly string[], value: MergedLegacyValue): Note => {
  const key = ["config", ...path].join(".");
  if (value.kind === "tagged")
    return {
      message: `${key} is a tagged file reference and was not read.`,
      remediation: `Write the settings from that file under ${key} and convert again.`,
    };
  return {
    message: isEmpty(value)
      ? `${key} has no value, so there is nothing to convert.`
      : `Lando 3's ${lando3Id === UNKNOWN_LAMP ? "" : `${lando3Id} `}recipe did nothing with ${key}, so nothing is lost.`,
    remediation: "Remove it, or set what you meant on the service in the converted Landofile.",
  };
};

const settingsOf = (
  config: MergedLegacyValue,
  { recipeId, lando3Id, options }: AppRecipe & { readonly options: Readonly<Record<string, unknown>> },
  diagnostics: ConfigTranslateDiagnostic[],
): MergedLegacyValue | undefined => {
  const keys = CONFIG_KEYS[lando3Id] ?? {};
  let settings: MergedLegacyValue | undefined;
  const visit = (value: MergedLegacyValue, path: readonly string[]) => {
    const name = path.join(".");
    if (name === "config" && value.kind === "mapping") {
      for (const [key, child] of value.entries) visit(child, [...path, key]);
      return;
    }
    const known = Object.hasOwn(keys, name) ? keys[name] : undefined;
    const setting = known !== undefined && "path" in known ? known : undefined;
    const converted = isEmpty(value) ? undefined : setting?.as === undefined ? value : setting.as(value);
    if (setting === undefined || converted === undefined) {
      const lost = known === undefined || "path" in known ? unused(lando3Id, path, value) : known;
      const plain = mergedToPlain(value);
      const { message, remediation } =
        (plain === false && "unwanted" in lost ? lost.unwanted : undefined) ?? lost;
      for (const occurrence of locationsOf(value))
        diagnostics.push(
          recipeSetting({
            kind: "dropped",
            message,
            remediation: typeof remediation === "string" ? remediation : remediation(plain),
            occurrence,
          }),
        );
      return;
    }
    settings = mergeValue(settings, nested(setting.path, converted));
  };
  if (config.kind === "mapping")
    for (const [key, value] of config.entries) {
      // Every other option refuses an empty value; Lando 3 read this one as unset.
      if (
        configOption(recipeId, key, options) === undefined ||
        (key === "composer_version" && value.kind === "scalar" && isEmpty(value))
      )
        visit(value, [key]);
    }
  return settings;
};

/** Whether the app's environment sets `PORT`, which conversion turns into the service's port. */
const setsPort = (merged: MergedLegacyValue | undefined): boolean => {
  const names = (environment: unknown): boolean =>
    Array.isArray(environment)
      ? environment.some((entry: unknown) =>
          typeof entry === "string" ? /^PORT(?:=|$)/u.test(entry) : names(entry),
        )
      : Object.hasOwn(mapping(environment), "PORT");
  const { environment, overrides } = mapping(mapping(mapping(mergedToPlain(merged)).services).appserver);
  return names(environment) || names(mapping(overrides).environment);
};

/** What a Lando 3 recipe set up without a word in the file, and the Lando 4 recipe does not. */
const recipeDefaults = (
  view: LegacyPrefixView,
  lando3Id: string,
  diagnostics: ConfigTranslateDiagnostic[],
): MergedLegacyValue | undefined => {
  const { merged } = view;
  const occurrence = occurrencesAt(view.recipe, []).at(-1);
  if (occurrence === undefined) return undefined;
  const has = (value: MergedLegacyValue | undefined, ...path: readonly string[]) =>
    occurrencesAt(value, path).length > 0;
  const app = mapping(mergedToPlain(merged));
  let defaults: MergedLegacyValue | undefined;
  const add = (path: readonly string[], value: string | number | boolean) => {
    defaults = mergeValue(defaults, nested(path, scalarAt(value, occurrence)));
  };
  for (const [task, command] of Object.entries(LANDO3_RECIPES[lando3Id]?.tasks ?? {})) {
    add(["tooling", task, "service"], "appserver");
    add(["tooling", task, "cmd"], command);
  }
  if (lando3Id !== "mean") return defaults;
  const { appserver } = mapping(app.services);
  const note = (text: { readonly message: string; readonly remediation: string }) =>
    diagnostics.push(recipeSetting({ kind: "generated", ...text, occurrence }));
  const { type = "node" } = mapping(appserver);
  if (isServer(type) && !has(merged, "services", "appserver", "port") && !setsPort(merged)) {
    const { port } = lando3ReachedPort(mapping(appserver), {
      routed: routedPorts(mapping(app.proxy).appserver, []),
    });
    add(["services", "appserver", "port"], port);
    note(keptPort("api", port));
  }
  // The Lando 4 recipe installs packages in its own command, so only an app that replaces that needs this.
  if (has(merged, "services", "appserver", "command") && !has(view.config, "build")) {
    add(["services", "appserver", "build_internal"], "npm install");
    note({
      message: "Kept npm install, which Lando 3 ran before a MEAN app's command when config set no build.",
      remediation: "Change the command under services.api.build if the app uses another package manager.",
    });
  }
  return defaults;
};

// Conversion keeps what the recipe defines when one of these keys is empty, so it keeps its settings too.
const RECIPE_SECTIONS: ReadonlySet<string> = new Set([
  "services",
  "services.appserver",
  "services.cache",
  "services.database",
  "tooling",
]);

/** Every recipe has these, so `false` leaves them too. */
const RECIPE_SERVICES: ReadonlySet<string> = new Set(["services.appserver", "services.database"]);

/** The author's sections without the empty keys that would erase what `config` sets there. */
const withoutEmptySections = (
  authored: MergedLegacyValue | undefined,
  settings: MergedLegacyValue | undefined,
  path: readonly string[] = [],
): MergedLegacyValue | undefined =>
  authored?.kind !== "mapping" || settings?.kind !== "mapping"
    ? authored
    : {
        ...authored,
        entries: new Map(
          [...authored.entries].flatMap(([key, value]) => {
            const under = settings.entries.get(key);
            const section = [...path, key];
            const isOff =
              value.kind === "scalar" && value.value === false && RECIPE_SERVICES.has(section.join("."));
            const isUnset = isOff || (isEmpty(value) && RECIPE_SECTIONS.has(section.join(".")));
            if (isUnset && under?.kind === "mapping") return [];
            const kept = withoutEmptySections(value, under, section);
            return kept === undefined ? [] : [[key, kept] as const];
          }),
        ),
      };

const withSettings = (authored: MergedLegacyValue | undefined, added: MergedLegacyValue) =>
  mergeValue(added, withoutEmptySections(authored, added));

/** Lando 3 built one recipe from every file: the last one named, whichever file configured it. */
const lastRecipe = (
  folded: readonly LegacyPrefixView[],
  established: AppRecipe | undefined,
): AppRecipe | undefined => {
  const named = classifyRecipe(folded.at(-1)?.recipe);
  return named?._tag === "supported" ? named : established;
};

const lando3Info = (file: string) => ({
  message: `Lando 4 doesn't set LANDO_INFO, which ${file} may read for the database settings.`,
  remediation:
    "If it does, write them there: host database, with the user, password, and name under services.database.creds.",
});

interface RecipeNote extends Note {
  /** The `config` key that says it instead. */
  readonly unlessSet?: string;
}

/** What an app on this recipe can depend on in files that conversion never reads. */
const RECIPE_NOTES: Readonly<Record<string, readonly RecipeNote[]>> = {
  backdrop: [lando3Info("settings.php")],
  drupal7: [lando3Info("settings.php"), { ...lando3Drush(installDrush()), unlessSet: "drush" }],
  drupal8: [lando3Info("settings.php"), { ...lando3Drush(DRUPAL8_DRUSH), unlessSet: "drush" }],
  drupal9: [lando3Info("settings.php")],
  drupal10: [lando3Info("settings.php")],
  drupal: [lando3Info("settings.php")],
  wordpress: [lando3Info("wp-config.php")],
  laravel: [
    {
      message:
        "Lando 4 writes this app's database settings into its .env file at each start. Lando 3 didn't.",
      remediation:
        "Keep a copy of .env if you changed it. To keep Lando out of it, set services.appserver.dotenv to !reset in .lando.local.yml.",
    },
  ],
};

interface EstablishedSettings {
  readonly recipe: AppRecipe | undefined;
  readonly settings: V4Wire;
}

/** Each view with the versions and the web root that its recipe's `config` left to Lando 3. */
export const withLando3Versions = (
  folded: readonly LegacyPrefixView[],
  below: EstablishedSettings,
  ports: Pick<Lando3TranslatorPorts, "recipeOptions" | "serviceFacts">,
): {
  readonly views: readonly LegacyPrefixView[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
} => {
  const recipe = lastRecipe(folded, below.recipe);
  const recipeId = recipe?.recipeId;
  const databaseType = mapping(mapping(below.settings.services).database).type;
  const snapshot = recipeId === undefined ? undefined : ports.recipeOptions.get(recipeId);
  const changes = new Map<string, VersionChange>();
  const narrowed: ConfigTranslateDiagnostic[] = [];
  let noteAt: LegacyOccurrence | undefined;
  let refusal: ConfigTranslateDiagnostic | undefined;
  // A later file can pick the version, but a local one does so for one person only.
  const shared = folded.findLast(
    ({ targetLayer }) => landofileLayerRank(targetLayer) <= landofileLayerRank("canonical"),
  );
  const lando3Id = recipe?.lando3Id === UNKNOWN_LAMP ? recipe.recipeId : (recipe?.lando3Id ?? "");
  const versionContext = { established: mapping(below.settings.services), recipe: lando3Id };
  const isNewApp = recipeId !== below.recipe?.recipeId;
  let stays: readonly Note[] = [];
  let optionBelow: string | undefined;
  const views = folded.map((view) => {
    const isEffective = view === shared || view === folded.at(-1);
    const note = (change: VersionChange, at: LegacyOccurrence | undefined) => {
      if (!isEffective) return;
      changes.set(`${change.setting} ${change.id} ${change.from} ${change.to}`, change);
      noteAt ??= at;
    };
    const noteServices = () => {
      const { services } = mapping(mergedToPlain(view.merged));
      for (const change of serviceVersionChanges(mapping(services), ports.serviceFacts, versionContext))
        note(change, occurrencesAt(view.merged, ["services", change.service, "type"]).at(-1));
    };
    if (recipe === undefined || snapshot === undefined) {
      noteServices();
      return view;
    }
    const fallback =
      occurrencesAt(view.recipe, []).at(-1) ??
      occurrencesAt(view.config, []).at(-1) ??
      occurrencesAt(view.merged, ["services", "database", "type"]).at(-1);
    if (fallback === undefined || view.config?.kind === "tagged") {
      noteServices();
      return view;
    }
    const authored = view.config?.kind === "mapping" ? view.config : undefined;
    const services = mapping(mapping(mergedToPlain(view.merged)).services);
    const settled = settleVersions(
      lando3Id,
      {
        config: mapping(mergedToPlain(authored)),
        services:
          below.recipe === undefined && typeof databaseType === "string"
            ? { ...services, database: { type: databaseType, ...mapping(services.database) } }
            : services,
        // Over an app already on this recipe, its files hold the versions.
        isNamed: view.recipe !== undefined && isNewApp,
        // Without a recipe, an earlier file set its database's type itself, which wins as in Lando 3.
        databaseBelow:
          below.recipe !== undefined && typeof databaseType === "string" && !databaseType.includes("{{")
            ? databaseType
            : undefined,
        optionBelow,
      },
      { snapshot, serviceFacts: ports.serviceFacts },
    );
    optionBelow = settled.config.database;
    const at = (key: string) => occurrencesAt(view.config, [key]).at(-1) ?? fallback;
    if (isEffective)
      for (const review of settled.reviews) {
        const occurrence = at(review.key);
        if (review.kind === "changed") note(review, occurrence);
        else
          narrowed.push(
            recipeSetting({
              kind: "needs-review",
              ...narrowedVersionNote(review.id, review.from, review.to),
              occurrence,
            }),
          );
      }
    if (isEffective && settled.refusal !== undefined)
      refusal ??= recipeSetting({ kind: "unsupported", ...settled.refusal, occurrence: fallback });
    noteServices();
    const entries = new Map(authored?.entries);
    const database = at("database");
    for (const [key, value] of Object.entries(settled.config)) {
      if (value === undefined) entries.delete(key);
      else entries.set(key, scalarAt(value, at(key)));
    }
    return {
      ...view,
      ...(entries.size === 0
        ? authored === undefined || authored.entries.size === 0
          ? {}
          : { config: undefined }
        : {
            config: {
              kind: "mapping",
              entries,
              occurrences: authored?.occurrences ?? [fallback],
            } as const,
          }),
      merged:
        settled.databaseType === undefined || (below.recipe === undefined && typeof databaseType === "string")
          ? view.merged
          : withSettings(
              view.merged,
              nested(["services", "database", "type"], scalarAt(settled.databaseType, database)),
            ),
    };
  });
  const naming = folded.findLast(({ recipe }) => recipe !== undefined);
  const namedAt =
    recipe?.lando3Id === below.recipe?.lando3Id ? undefined : occurrencesAt(naming?.recipe, []).at(-1);
  const setKeys = folded.at(-1)?.config;
  if (namedAt !== undefined && recipe !== undefined && snapshot !== undefined && !isNewApp) {
    // The app stays on its Lando 4 recipe, and which of its versions the author picked no longer shows.
    const config = mapping(mergedToPlain(setKeys));
    const services = mapping(mapping(mergedToPlain(folded.at(-1)?.merged)).services);
    const alone = settleVersions(
      lando3Id,
      { config, services, isNamed: true, databaseBelow: undefined },
      { snapshot, serviceFacts: ports.serviceFacts },
    );
    const held = recipePhpVersion(
      below.settings,
      establishedRecipe(below.settings)?.provenance.options ?? {},
    );
    const php = alone.config.php ?? String(snapshot.defaults.php);
    const isOwn =
      config.php !== undefined ||
      mapping(services.appserver).type !== undefined ||
      hasOwnImage(mapping(services.appserver));
    if (alone.refusal !== undefined && below.recipe?.lando3Id !== UNKNOWN_LAMP)
      refusal = recipeSetting({ kind: "unsupported", ...alone.refusal, occurrence: namedAt });
    else if (held !== undefined && !isOwn && alone.refusal !== undefined)
      stays = [
        {
          message: `Drupal 8 doesn't run on PHP 8. An earlier file of this app has PHP ${held}, which stays.`,
          remediation: "If the site is still on Drupal 8, upgrade it to 9.4 or later in Lando 3 first.",
        },
      ];
    else if (held !== undefined && !isOwn && held !== php)
      stays = [
        {
          message: `A ${recipe.lando3Id} app that names no PHP version gets PHP ${php}. An earlier file of this one has PHP ${held}, which stays.`,
          remediation: `If the app never named ${held}, set services.appserver.type to php:${php} here.`,
        },
      ];
  }
  const notes = [
    ...stays,
    ...(namedAt === undefined || recipe === undefined ? [] : (RECIPE_NOTES[recipe.lando3Id] ?? [])).filter(
      ({ unlessSet }) => unlessSet === undefined || occurrencesAt(setKeys, [unlessSet]).length === 0,
    ),
  ];
  return {
    views,
    diagnostics: [
      ...(refusal === undefined ? [] : [refusal]),
      ...narrowed,
      ...(noteAt === undefined
        ? []
        : [
            recipeSetting({
              kind: "needs-review",
              ...versionNote([...changes.values()], ports.serviceFacts),
              occurrence: noteAt,
            }),
          ]),
      ...(namedAt === undefined
        ? []
        : notes.map(({ message, remediation }) =>
            recipeSetting({ kind: "needs-review", message, remediation, occurrence: namedAt }),
          )),
    ],
  };
};

/** The setting each `config` key of these files' recipe sets, in the Lando 3 spelling. */
export const configSettingOf =
  (
    folded: readonly LegacyPrefixView[],
    established: AppRecipe | undefined,
    recipeOptions: Lando3TranslatorPorts["recipeOptions"],
  ): SourceMoves["configSetting"] =>
  ([_config, key, ...rest]) => {
    const recipe = lastRecipe(folded, established);
    if (recipe === undefined || typeof key !== "string") return undefined;
    const { recipeId, lando3Id } = recipe;
    const option = configOption(recipeId, key, recipeOptions.get(recipeId)?.optionTypes ?? {});
    if (option !== undefined) return { target: ["recipe", "options", option, ...rest], depth: 1 };
    const depth = key === "config" ? 3 : 2;
    const name = key === "config" ? `config.${rest[0]}` : key;
    const keys = CONFIG_KEYS[lando3Id] ?? {};
    const setting = Object.hasOwn(keys, name) ? keys[name] : undefined;
    return setting !== undefined && "path" in setting
      ? { target: [...setting.path, ...rest.slice(depth - 2)], depth }
      : undefined;
  };

/** The PHP script these recipes give a task for. */
const CONSOLES: Readonly<Record<string, { readonly task: string; readonly script: string }>> = {
  laravel: { task: "artisan", script: "artisan" },
  symfony: { task: "console", script: "bin/console" },
};

/** Lando 3 looked for the script beside the webroot. Lando 4 looks in the app root. */
const consoleTask = (
  { config }: LegacyPrefixView,
  recipeId: string,
  below: V4Wire,
): MergedLegacyValue | undefined => {
  const console = CONSOLES[recipeId];
  const { webroot } = mapping(mergedToPlain(config));
  const occurrence = occurrencesAt(config, ["webroot"]).at(-1);
  if (console === undefined || typeof webroot !== "string" || occurrence === undefined) return undefined;
  const { task, script } = console;
  const commandFor = (root: string) => {
    const folder = posix.resolve("/app", root, "..");
    return `php ${posix.join(folder.startsWith("/app/") ? folder : "/app", script)}`;
  };
  const { cmd } = mapping(mapping(below.tooling)[task]);
  if (cmd === undefined || equal(cmd, [":php-local", script])) {
    if (commandFor(webroot) === `php /app/${script}`) return undefined;
  } else if (cmd !== commandFor(String(mapping(mapping(below.recipe).options).webroot))) return undefined;
  return mergeValue(
    nested(["tooling", task, "service"], scalarAt("appserver", occurrence)),
    nested(["tooling", task, "cmd"], scalarAt(commandFor(webroot), occurrence)),
  );
};

/** Each view with its recipe's `config` settings merged under the sections the author wrote. */
export const withConfigSettings = (
  folded: readonly LegacyPrefixView[],
  below: EstablishedSettings,
  recipeOptions: Lando3TranslatorPorts["recipeOptions"],
): {
  readonly views: readonly LegacyPrefixView[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
} => {
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const recipe = lastRecipe(folded, below.recipe);
  if (recipe === undefined) return { views: folded, diagnostics };
  const { recipeId, lando3Id } = recipe;
  const options = recipeOptions.get(recipeId)?.optionTypes ?? {};
  const views = folded.map((view) => {
    const settings =
      view.config === undefined ? undefined : settingsOf(view.config, { ...recipe, options }, diagnostics);
    const under = (above: LegacyPrefixView, added: MergedLegacyValue | undefined): LegacyPrefixView =>
      added === undefined ? above : { ...above, merged: withSettings(above.merged, added) };
    const settled = under(under(view, consoleTask(view, recipeId, below.settings)), settings);
    // Over an app already on this recipe, its files hold all of this, whatever it is.
    return lando3Id !== below.recipe?.lando3Id
      ? under(settled, recipeDefaults(settled, lando3Id, diagnostics))
      : settled;
  });
  return { views, diagnostics };
};
