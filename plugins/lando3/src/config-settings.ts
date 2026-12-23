/**
 * Lando 3 recipe `config` keys as the settings Lando 3 made of them.
 *
 * A Lando 3 recipe built `services`, `tooling`, and `proxy` from its `config` and merged the app's own
 * sections over them. A key that is an option of the Lando 4 recipe stays one. The rest rejoin the
 * legacy document here, under what the author wrote, and convert like any other setting. The merged
 * values keep their authored locations, so diagnostics point at `config`.
 */
import type { ConfigTranslateDiagnostic, LandofileLayer } from "@lando/sdk/schema";
import type { Lando3TranslatorPorts, LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { recipeSetting } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { mergeValue, mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { mapping } from "./lowering-contract.ts";
import { classifyRecipe, configOption } from "./recipe-options.ts";

interface Setting {
  readonly path: readonly string[];
  /** `undefined` when Lando 3 made nothing of the value. */
  readonly as?: (value: MergedLegacyValue) => MergedLegacyValue | undefined;
}
/** Something Lando 3 did with a key that Lando 4 has no setting for. */
interface Lost {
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
    remediation: "To serve another service, give it a route under proxy.",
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
    bee: notInstalled("Bee"),
    drush: notInstalled("Drush"),
    backdrush: notInstalled("Backdrush"),
  },
  drupal: { ...PHP, drush_uri: to("services.appserver.overrides.environment.DRUSH_OPTIONS_URI") },
  mean: {
    ...SHARED,
    build: to("services.appserver.build_internal"),
    command: to("services.appserver.command"),
    globals: to("services.appserver.globals"),
    port: to("services.appserver.port"),
    ssl: to("services.appserver.ssl"),
  },
};

const unused = (recipeId: string, path: readonly string[], value: MergedLegacyValue): Lost => {
  const key = ["config", ...path].join(".");
  if (value.kind === "tagged")
    return {
      message: `${key} is a tagged file reference and was not read.`,
      remediation: `Write the settings from that file under ${key} and convert again.`,
    };
  return {
    message: isEmpty(value)
      ? `${key} has no value, so there is nothing to convert.`
      : `Lando 3's ${recipeId} recipe did nothing with ${key}, so nothing is lost.`,
    remediation: "Remove it, or set what you meant on the service in the converted Landofile.",
  };
};

const settingsOf = (
  config: MergedLegacyValue,
  {
    recipeId,
    options,
    covered,
  }: {
    readonly recipeId: string;
    readonly options: Readonly<Record<string, unknown>>;
    readonly covered: boolean;
  },
  diagnostics: ConfigTranslateDiagnostic[],
): MergedLegacyValue | undefined => {
  const keys = CONFIG_KEYS[recipeId] ?? {};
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
      const lost = known === undefined || "path" in known ? unused(recipeId, path, value) : known;
      for (const occurrence of locationsOf(value))
        diagnostics.push(recipeSetting({ kind: "dropped", ...lost, occurrence }));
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
      // A covered file converts no recipe, so with no option to hold it this is a setting on the service.
      else if (covered && key === "composer_version" && !Object.hasOwn(options, "composer"))
        settings = mergeValue(settings, nested(["services", "appserver", "composer_version"], value));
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

/**
 * Lando 3's MEAN defaults that the Lando 4 recipe does not share. An app that kept them listens on port
 * 80, since Lando 3 never set `PORT`, and expects `npm install` to run before its own command. The Lando 4
 * recipe installs packages in its own command, so only an app that replaces that needs the build step.
 */
const meanDefaults = (
  view: LegacyPrefixView,
  diagnostics: ConfigTranslateDiagnostic[],
): MergedLegacyValue | undefined => {
  const { merged } = view;
  const occurrence = occurrencesAt(view.recipe, []).at(-1);
  if (occurrence === undefined) return undefined;
  const has = (value: MergedLegacyValue | undefined, ...path: readonly string[]) =>
    occurrencesAt(value, path).length > 0;
  let defaults: MergedLegacyValue | undefined;
  const add = (path: string, value: MergedLegacyValue, message: string, remediation: string) => {
    defaults = mergeValue(defaults, nested(["services", "appserver", path], value));
    diagnostics.push(recipeSetting({ kind: "generated", message, remediation, occurrence }));
  };
  if (!has(merged, "services", "appserver", "port") && !setsPort(merged))
    add(
      "port",
      scalarAt(80, occurrence),
      "Kept port 80, where Lando 3 expected a MEAN app to listen when config set no port.",
      "Lando 4 also passes the port to the app as PORT. Change services.api.port if the app listens elsewhere.",
    );
  if (has(merged, "services", "appserver", "command") && !has(view.config, "build"))
    add(
      "build_internal",
      scalarAt("npm install", occurrence),
      "Kept npm install, which Lando 3 ran before a MEAN app's command when config set no build.",
      "Change the command under services.api.build if the app uses another package manager.",
    );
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
            if (isEmpty(value) && under?.kind === "mapping" && RECIPE_SECTIONS.has(section.join(".")))
              return [];
            const kept = withoutEmptySections(value, under, section);
            return kept === undefined ? [] : [[key, kept] as const];
          }),
        ),
      };

/** Each view with its recipe's `config` settings merged under the sections the author wrote. */
export const withConfigSettings = (
  folded: readonly LegacyPrefixView[],
  {
    establishedId,
    covered,
  }: { readonly establishedId: string | undefined; readonly covered: ReadonlySet<LandofileLayer> },
  recipeOptions: Lando3TranslatorPorts["recipeOptions"],
): {
  readonly views: readonly LegacyPrefixView[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
} => {
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  // Lando 3 built one recipe from every file: the last one named, whichever file configured it.
  const named = classifyRecipe(folded.findLast(({ targetLayer }) => !covered.has(targetLayer))?.recipe);
  const recipeId = named?._tag === "supported" ? named.recipeId : establishedId;
  if (recipeId === undefined) return { views: folded, diagnostics };
  const options = recipeOptions.get(recipeId)?.optionTypes ?? {};
  const views = folded.map((view) => {
    const settings =
      view.config === undefined
        ? undefined
        : settingsOf(view.config, { recipeId, options, covered: covered.has(view.targetLayer) }, diagnostics);
    const under = (above: LegacyPrefixView, added: MergedLegacyValue | undefined): LegacyPrefixView =>
      added === undefined
        ? above
        : { ...above, merged: mergeValue(added, withoutEmptySections(above.merged, added)) };
    const settled = under(view, settings);
    // Over an app already on this recipe, its files hold the port and command, whatever they are.
    return recipeId === "mean" && recipeId !== establishedId
      ? under(settled, meanDefaults(settled, diagnostics))
      : settled;
  });
  return { views, diagnostics };
};
