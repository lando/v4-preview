import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type {
  ConfigTranslateDiagnostic,
  RecipeOptionType,
  RecipeOptionValue,
  RecipeSnapshot,
} from "@lando/sdk/schema";
import { resolveCatalogType } from "./catalog.ts";
import {
  type RecipeComposerRequest,
  recipePhpVersion,
  translateComposerVersion,
} from "./composer-version.ts";
import type { Lando3TranslatorPorts, LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { type LegacyPrefixView, authoredAppserver } from "./effective-views.ts";
import { type AppRecipe, LAMP_DRUPALS } from "./lando3-defaults.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { spanOf } from "./service-diagnostics.ts";

const LEGACY_RECIPE_IDS: ReadonlySet<string> = new Set([
  "drupal",
  "wordpress",
  "lamp",
  "lemp",
  "laravel",
  "symfony",
  "backdrop",
  "joomla",
  "mean",
]);
const LEGACY_CACHE_RECIPES: ReadonlySet<string> = new Set(["laravel", "symfony"]);
const HOSTER_RECIPE_IDS: ReadonlySet<string> = new Set([
  "pantheon",
  "platformsh",
  "upsun",
  "lagoon",
  "acquia",
]);
interface RecipeAlias extends AppRecipe {
  readonly pinned: Readonly<Record<string, RecipeOptionValue>>;
}
const LEGACY_RECIPE_ALIASES: ReadonlyMap<string, RecipeAlias> = new Map<string, RecipeAlias>([
  ["drupal11", { recipeId: "drupal", lando3Id: "drupal", pinned: { drupal: "11" } }],
  ...[...LAMP_DRUPALS].map((lando3Id) => [lando3Id, { recipeId: "lamp", lando3Id, pinned: {} }] as const),
]);

type RecipeClassification =
  | ({ readonly _tag: "supported" } & RecipeAlias)
  | {
      readonly _tag: "unsupported";
      readonly legacyId: string;
      readonly reason: "hoster" | "unknown" | "non-string" | "no-v4-version";
    };

const valueDescription = (value: MergedLegacyValue): string => {
  switch (value.kind) {
    case "scalar":
      return String(value.value);
    case "tagged":
      return value.tag;
    case "mapping":
      return "mapping";
    case "sequence":
      return "sequence";
  }
};

export const classifyRecipe = (recipe: MergedLegacyValue | undefined): RecipeClassification | undefined => {
  if (recipe === undefined) return undefined;
  if (recipe.kind !== "scalar" || typeof recipe.value !== "string") {
    return { _tag: "unsupported", legacyId: valueDescription(recipe), reason: "non-string" };
  }
  const legacyId = recipe.value;
  if (HOSTER_RECIPE_IDS.has(legacyId)) return { _tag: "unsupported", legacyId, reason: "hoster" };
  const alias = LEGACY_RECIPE_ALIASES.get(legacyId);
  if (alias !== undefined) return { _tag: "supported", ...alias };
  if (legacyId === "drupal6") return { _tag: "unsupported", legacyId, reason: "no-v4-version" };
  return LEGACY_RECIPE_IDS.has(legacyId)
    ? { _tag: "supported", recipeId: legacyId, lando3Id: legacyId, pinned: {} }
    : { _tag: "unsupported", legacyId, reason: "unknown" };
};

/** The Lando 3 recipe these files end up with, if one of them names it. */
export const namedRecipe = (folded: readonly LegacyPrefixView[]): string | undefined => {
  const named = classifyRecipe(folded.at(-1)?.recipe);
  return named?._tag === "supported" ? named.lando3Id : undefined;
};

interface MappedConfigEntry {
  readonly legacyKey: string;
  readonly occurrences: ReadonlyArray<LegacyOccurrence>;
}
interface MappedOptions {
  readonly options: Readonly<Record<string, RecipeOptionValue>>;
  readonly invalid: ReadonlyArray<
    MappedConfigEntry & { readonly option: string; readonly spec: RecipeOptionType }
  >;
  readonly blocked: boolean;
  readonly composer: RecipeComposerRequest | undefined;
  readonly composerOff: boolean;
  readonly optionOccurrences: ReadonlyMap<string, LegacyOccurrence>;
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
}

/** The Lando 3 `config` key that sets a Lando 4 recipe option. */
export const legacyConfigKey = (recipeId: string, option: string): string =>
  recipeId === "drupal" && option === "webserver" ? "via" : option;

/** The Lando 4 recipe option a Lando 3 `config` key sets, if the recipe has one. */
export const configOption = (
  recipeId: string,
  legacyKey: string,
  options: Readonly<Record<string, unknown>>,
): string | undefined => {
  // Lando 3's `composer` listed global packages; `composer_version` chose the release.
  if (legacyKey === "composer") return undefined;
  if (legacyKey === "composer_version" && Object.hasOwn(options, "php")) return "composer";
  const option = legacyKey === legacyConfigKey(recipeId, "webserver") ? "webserver" : legacyKey;
  return Object.hasOwn(options, option) ? option : undefined;
};

/** Historic provenance can contain answers the shipped recipe no longer accepts. */
export const replayableOptions = (
  options: Readonly<Record<string, RecipeOptionValue>>,
  types: RecipeSnapshot["optionTypes"],
): Readonly<Record<string, RecipeOptionValue>> =>
  Object.fromEntries(
    Object.entries(options).filter(([name, value]) => {
      const type = Object.hasOwn(types, name) ? types[name] : undefined;
      return type !== undefined && optionValueMatchesDescriptor(type, value);
    }),
  );

const coerceOption = (value: unknown, spec: RecipeOptionType): RecipeOptionValue | undefined => {
  if (spec.kind === "optional") return coerceOption(value, spec.inner);
  if (spec.kind === "array") {
    if (!Array.isArray(value)) return undefined;
    const items = value.map((item: unknown) => coerceScalar(item, spec.items));
    return items.every((item) => item !== undefined) && optionValueMatchesDescriptor(spec, items)
      ? items
      : undefined;
  }
  return coerceScalar(value, spec);
};

const coerceScalar = (value: unknown, spec: RecipeOptionType): string | number | boolean | undefined => {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return undefined;
  if (optionValueMatchesDescriptor(spec, value)) return value;
  // Legacy YAML numbers used for string versions have already lost their spelling.
  if (spec.kind === "string" || (spec.kind === "enum" && typeof value === "number")) {
    const text = String(value);
    return optionValueMatchesDescriptor(spec, text) ? text : undefined;
  }
  return undefined;
};

export const mapConfigOptions = (
  recipe: Extract<RecipeClassification, { _tag: "supported" }>,
  view: LegacyPrefixView,
  input: {
    readonly metadata: Pick<RecipeSnapshot, "optionTypes" | "defaults">;
    readonly baseOptions: Readonly<Record<string, RecipeOptionValue>> | undefined;
    readonly established: V4Wire | undefined;
    readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  },
): MappedOptions => {
  const { config } = view;
  const { metadata, baseOptions, established, serviceFacts } = input;
  const { recipeId, pinned } = recipe;
  const { optionTypes, defaults } = metadata;
  const options = { ...defaults, ...pinned, ...baseOptions };
  const invalid: Array<MappedOptions["invalid"][number]> = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const optionOccurrences = new Map<string, LegacyOccurrence>();
  let legacyComposer: { readonly value: unknown; readonly occurrence: LegacyOccurrence } | undefined;
  let composer: MappedOptions["composer"];
  const appserver = authoredAppserver(view);
  if (config?.kind === "mapping") {
    for (const [legacyKey, value] of config.entries) {
      const direct = occurrencesAt(config, [legacyKey]);
      const occurrences = direct.length > 0 ? direct : occurrencesAt(config, []);
      if (legacyKey === "composer_version" && Object.hasOwn(optionTypes, "php")) {
        const occurrence = occurrences.at(-1);
        if (occurrence !== undefined) legacyComposer = { value: mergedToPlain(value), occurrence };
        continue;
      }
      // Lando 3 Laravel and Symfony took "redis", "memcached", or either with a version, and "none" by default.
      if (legacyKey === "cache" && LEGACY_CACHE_RECIPES.has(recipeId)) {
        options.redis = String(mergedToPlain(value)).includes("redis");
        const occurrence = occurrences.at(-1);
        if (occurrence !== undefined) optionOccurrences.set("redis", occurrence);
        continue;
      }
      const option = configOption(recipeId, legacyKey, optionTypes);
      const spec = option === undefined ? undefined : optionTypes[option];
      if (option === undefined || spec === undefined) continue;
      const authored = mergedToPlain(value);
      const server =
        option === "webserver" && typeof authored === "string" ? authored.split(":")[0] : undefined;
      const accepted = coerceOption(authored, spec) ?? coerceOption(server, spec);
      const winner = occurrences.at(-1);
      if (accepted !== undefined && accepted === server && accepted !== authored && winner !== undefined)
        diagnostics.push({
          sourceId: winner.sourceId,
          keyPath: winner.keyPath,
          ...spanOf(winner),
          kind: "needs-review",
          message: `Lando 4 picks the ${server} version itself, so ${authored} became ${server}.`,
          remediation: `Check the app on that version. recipe.options.${option} takes no version.`,
        });
      if (accepted === undefined) {
        invalid.push({ legacyKey, occurrences, option, spec });
      } else {
        options[option] = accepted;
        if (winner !== undefined) optionOccurrences.set(option, winner);
      }
    }
  }
  if (legacyComposer !== undefined) {
    const { value, occurrence } = legacyComposer;
    const location = { sourceId: occurrence.sourceId, keyPath: occurrence.keyPath, ...spanOf(occurrence) };
    if (appserver?.has("composer_version")) {
      diagnostics.push({
        ...location,
        kind: "dropped",
        message: "The appserver service overrides the recipe's Composer setting.",
        remediation: "Review the Composer setting on the converted appserver service.",
      });
    } else {
      const option = optionTypes.composer;
      const type = mergedToPlain(appserver?.get("type"));
      const resolution = typeof type === "string" ? resolveCatalogType(type, serviceFacts) : undefined;
      const phpVersion =
        resolution?._tag === "resolved" && resolution.id === "php"
          ? resolution.version
          : recipePhpVersion(established, options);
      if (option === undefined) composer = { value, phpVersion, occurrence };
      else {
        const translated = translateComposerVersion(value, serviceFacts.php?.composer, {
          phpVersion,
          key: "recipe.options.composer",
          option,
        });
        if (translated.diagnostic !== undefined) diagnostics.push({ ...location, ...translated.diagnostic });
        if (translated.value !== undefined) {
          options.composer = translated.value;
          optionOccurrences.set("composer", occurrence);
        }
      }
    }
  }
  const serviceVersion = appserver?.get("composer_version");
  const composerOff =
    serviceVersion === undefined
      ? composer?.value === false || options.composer === false
      : mergedToPlain(serviceVersion) === false;
  const occurrence =
    serviceVersion !== undefined
      ? occurrencesAt(view.merged, ["services", "appserver", "composer_version"]).at(-1)
      : legacyComposer?.occurrence;
  if (occurrence !== undefined) optionOccurrences.set("composer", occurrence);
  return {
    options,
    invalid,
    blocked: config?.kind === "tagged",
    composer,
    composerOff,
    optionOccurrences,
    diagnostics,
  };
};
