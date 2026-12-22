import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type {
  ConfigTranslateDiagnostic,
  RecipeOptionType,
  RecipeOptionValue,
  RecipeSnapshot,
} from "@lando/sdk/schema";
import { resolveCatalogType } from "./catalog.ts";
import { type RecipeComposerRequest, translateComposerVersion } from "./composer-version.ts";
import type { Lando3TranslatorPorts, LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { type LegacyPrefixView, authoredAppserver } from "./effective-views.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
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
const HOSTER_RECIPE_IDS: ReadonlySet<string> = new Set([
  "pantheon",
  "platformsh",
  "upsun",
  "lagoon",
  "acquia",
]);
const LEGACY_RECIPE_ALIASES: ReadonlyMap<
  string,
  { readonly recipeId: string; readonly pinned: Readonly<Record<string, RecipeOptionValue>> }
> = new Map([["drupal11", { recipeId: "drupal", pinned: { drupal: "11" } }]]);

type RecipeClassification =
  | {
      readonly _tag: "supported";
      readonly recipeId: string;
      readonly pinned: Readonly<Record<string, RecipeOptionValue>>;
    }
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
  if (/^drupal[0-9]+$/.test(legacyId)) return { _tag: "unsupported", legacyId, reason: "no-v4-version" };
  return LEGACY_RECIPE_IDS.has(legacyId)
    ? { _tag: "supported", recipeId: legacyId, pinned: {} }
    : { _tag: "unsupported", legacyId, reason: "unknown" };
};

interface MappedConfigEntry {
  readonly legacyKey: string;
  readonly occurrences: ReadonlyArray<LegacyOccurrence>;
}
interface MappedOptions {
  readonly options: Readonly<Record<string, RecipeOptionValue>>;
  readonly dropped: ReadonlyArray<MappedConfigEntry>;
  readonly invalid: ReadonlyArray<
    MappedConfigEntry & { readonly option: string; readonly spec: RecipeOptionType }
  >;
  readonly blocked: boolean;
  readonly composer: RecipeComposerRequest | undefined;
  readonly composerOff:
    | { readonly inherited: boolean; readonly occurrence: LegacyOccurrence | undefined }
    | undefined;
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
}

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
    readonly establishedComposer: unknown;
    readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  },
): MappedOptions => {
  const { config } = view;
  const { metadata, baseOptions, serviceFacts } = input;
  const { recipeId, pinned } = recipe;
  const { optionTypes, defaults } = metadata;
  const options = { ...defaults, ...pinned, ...baseOptions };
  const dropped: MappedConfigEntry[] = [];
  const invalid: Array<MappedOptions["invalid"][number]> = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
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
      const option = recipeId === "drupal" && legacyKey === "via" ? "webserver" : legacyKey;
      const spec = Object.hasOwn(optionTypes, option) ? optionTypes[option] : undefined;
      if (spec === undefined) {
        dropped.push({ legacyKey, occurrences });
        continue;
      }
      const accepted = coerceOption(mergedToPlain(value), spec);
      if (accepted === undefined) {
        invalid.push({ legacyKey, occurrences, option, spec });
      } else {
        options[option] = accepted;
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
          : typeof options.php === "string"
            ? options.php
            : undefined;
      if (option === undefined) composer = { value, phpVersion, occurrence };
      else {
        const translated = translateComposerVersion(value, serviceFacts.php?.composer, {
          phpVersion,
          key: "recipe.options.composer",
          option,
        });
        if (translated.diagnostic !== undefined) diagnostics.push({ ...location, ...translated.diagnostic });
        if (translated.value !== undefined) options.composer = translated.value;
      }
    }
  }
  const serviceVersion = appserver?.get("composer_version");
  const inherited =
    serviceVersion === undefined &&
    legacyComposer === undefined &&
    optionTypes.composer === undefined &&
    input.establishedComposer === false;
  const disabled =
    serviceVersion === undefined
      ? inherited || composer?.value === false || options.composer === false
      : mergedToPlain(serviceVersion) === false;
  const occurrence =
    serviceVersion !== undefined
      ? occurrencesAt(view.merged, ["services", "appserver", "composer_version"]).at(-1)
      : (legacyComposer?.occurrence ?? occurrencesAt(config, ["composer"]).at(-1));
  return {
    options,
    dropped,
    invalid,
    blocked: config?.kind === "tagged",
    composer,
    composerOff: disabled ? { inherited, occurrence } : undefined,
    diagnostics,
  };
};
