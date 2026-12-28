/**
 * Plan the files of a full conversion so the recipe's variants stay live in them.
 *
 * The file that names the recipe holds what `lando init` would write, then the user's settings:
 * those no variant touches join the base, those that depend on a variant follow it under its
 * condition, and the few a variant would otherwise override come last. A higher file holds only what
 * its Lando 3 file changed, and changing an option there reselects the variants below it.
 */
import {
  isMergeDirective,
  isPlainRecord,
  mergeLandofiles,
  reset,
  splitLayerConfig,
} from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import type { LandofileLayer } from "@lando/sdk/schema";
import { Result } from "effect";
import { readsUnavailableConnectionUrl } from "./changed-services.ts";
import {
  type UngatedReference,
  conditionalSettings,
  ownServices,
  settingsInForce,
} from "./conditional-settings.ts";
import { fragmentDelta } from "./layer-delta.ts";
import type { PlannedLayer } from "./layer-delta-replay.ts";
import { sorted } from "./layer-delta-values.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";

/** One target file's cumulative recipe, if any file so far names one, and cumulative user settings. */
export interface LayerSettings {
  readonly layer: LandofileLayer;
  readonly recipe: V4Wire | undefined;
  readonly authored: V4Wire;
}

/** A removal in a higher file that also hides what a switched-off variant would set there. */
export interface HiddenVariantSetting {
  readonly layer: LandofileLayer;
  readonly path: readonly string[];
  readonly when: string;
}

interface RecipeVariant {
  readonly when: string;
  readonly config: V4Wire;
  readonly selected: boolean;
}

const resolve = (layers: readonly V4Wire[]): V4Wire => Result.getOrThrow(mergeRecipeLayers(layers));

const recipeParts = (recipe: V4Wire) => {
  const { variants, ...base } = recipe;
  const entries = Array.isArray(variants) ? variants.filter(isPlainRecord) : [];
  return {
    base,
    entries,
    configs: entries.map(({ config }) => mapping(config)),
    conditional: entries.flatMap((entry): readonly RecipeVariant[] => {
      if (typeof entry.when !== "string") return [];
      const { recipe: _recipe, ...selected } = resolve([{ recipe: recipe.recipe, variants: [entry] }]);
      return [
        { when: entry.when, config: mapping(entry.config), selected: Object.keys(selected).length > 0 },
      ];
    }),
  };
};

const definitionsOf = ({ base, conditional }: ReturnType<typeof recipeParts>) => ({
  base,
  variants: conditional,
});

/** Lay one raw file over another without applying the directives of either. */
const overlay = (left: V4Wire, right: V4Wire): V4Wire => ({
  ...left,
  ...Object.fromEntries(
    Object.entries(right).map(([key, value]) => {
      const below = left[key];
      const nested =
        isPlainRecord(below) && isPlainRecord(value) && !isMergeDirective(below) && !isMergeDirective(value);
      return [key, nested ? overlay(below, value) : value];
    }),
  ),
});

const valueAt = (value: unknown, path: readonly string[]): unknown =>
  path.reduce(
    (current: unknown, key) => (isMergeDirective(current) ? current : mapping(current)[key]),
    value,
  );

const directivePaths = (value: unknown, path: readonly string[] = []): readonly (readonly string[])[] =>
  isMergeDirective(value)
    ? [path]
    : isPlainRecord(value)
      ? Object.entries(value).flatMap(([key, child]) => directivePaths(child, [...path, key]))
      : [];

/** Directives the file needs beyond the user's own that a variant left off would also set. */
export const hiddenVariantSettings = (
  settings: readonly LayerSettings[],
  written: readonly { readonly layer: LandofileLayer; readonly fragment: V4Wire }[],
): readonly HiddenVariantSetting[] => {
  const first = settings.findIndex(({ recipe }) => recipe !== undefined);
  return settings.slice(first + 1).flatMap(({ layer, recipe, authored }) => {
    if (first < 0 || recipe === undefined) return [];
    const { variants: _variants, ...file } = written.find((entry) => entry.layer === layer)?.fragment ?? {};
    const { conditional } = recipeParts(recipe);
    return directivePaths(file).flatMap((path) => {
      if (isMergeDirective(valueAt(authored, path))) return [];
      const hidden = conditional.find(
        ({ selected, config }) => !selected && valueAt(config, path) !== undefined,
      );
      return hidden === undefined ? [] : [{ layer, path, when: hidden.when }];
    });
  });
};

/** The first file of the last recipe named; the recipe stays live from there up. */
const liveFrom = (settings: readonly LayerSettings[]): number => {
  const recipeId = (recipe: V4Wire | undefined) => mapping(recipe?.recipe).id;
  const last = settings.at(-1)?.recipe;
  return last === undefined
    ? settings.length
    : settings.findLastIndex(({ recipe }) => recipeId(recipe) !== recipeId(last)) + 1;
};

const userSettings = (recipe: V4Wire, authored: V4Wire) => {
  const definitions = definitionsOf(recipeParts(recipe));
  const own = ownServices(authored, definitions);
  const user = conditionalSettings(own, definitions);
  const byCondition = new Map(user.byCondition);
  for (const { when, config } of definitions.variants) {
    const services = Object.entries(mapping(config.services)).flatMap(([name, service]) => {
      const held = mapping(mapping(mapping(authored.services)[name]).environment);
      const gone = Object.entries(mapping(mapping(service).environment)).filter(
        ([key, value]) =>
          !Object.hasOwn(held, key) && readsUnavailableConnectionUrl(value, mapping(own.services)),
      );
      return gone.length === 0
        ? []
        : [
            [
              name,
              {
                environment: Object.fromEntries(gone.map(([key]) => [key, reset()])),
              },
            ],
          ];
    });
    if (services.length > 0)
      byCondition.set(when, overlay({ services: Object.fromEntries(services) }, byCondition.get(when) ?? {}));
  }
  return { ...user, byCondition };
};

/** References each file keeps to a service that only one of the recipe's variants defines. */
export const ungatedSettings = (
  settings: readonly LayerSettings[],
): readonly (UngatedReference & { readonly layer: LandofileLayer })[] =>
  settings
    .slice(liveFrom(settings))
    .flatMap(({ layer, recipe, authored }) =>
      recipe === undefined
        ? []
        : userSettings(recipe, authored).ungated.map((reference) => ({ ...reference, layer })),
    );

export const planLiveRecipeLayers = (settings: readonly LayerSettings[]): readonly PlannedLayer[] => {
  const live = liveFrom(settings);
  const owner = settings[live]?.recipe;
  const introduced = owner === undefined ? undefined : recipeParts(owner);
  const planned: PlannedLayer[] = [];
  let accumulated: V4Wire = {};
  let previous: { readonly recipe: V4Wire; readonly user: ReturnType<typeof userSettings> } | undefined;

  for (const [index, { layer, recipe, authored }] of settings.entries()) {
    if (index < live || recipe === undefined || introduced === undefined) {
      // Settings that depend on the recipe's variants wait for the file that names the recipe.
      const own =
        recipe === undefined && introduced !== undefined
          ? conditionalSettings(authored, definitionsOf(introduced)).always
          : authored;
      const desired = resolve(recipe === undefined ? [own] : [recipe, own]);
      planned.push({ layer, desired, fragment: fragmentDelta(accumulated, desired) });
      accumulated = desired;
      continue;
    }
    const parts = recipeParts(recipe);
    const definitions = definitionsOf(parts);
    const user = userSettings(recipe, authored);
    const conditional = (conditions: Iterable<string>, config: (when: string) => V4Wire) =>
      [...conditions].flatMap((when) => {
        const changes = config(when);
        return Object.keys(changes).length === 0 ? [] : [{ when, config: sorted(changes) }];
      });
    const desired = resolve([recipe, settingsInForce(ownServices(authored, definitions), definitions)]);
    if (previous === undefined) {
      const [moved, kept] = splitLayerConfig(user.always, parts.configs);
      const source = resolve([parts.base, moved]);
      const variants = [
        ...parts.entries,
        ...conditional(user.byCondition.keys(), (when) => user.byCondition.get(when) ?? {}),
        ...(Object.keys(kept).length === 0 ? [] : [{ config: sorted(kept) }]),
      ];
      planned.push({
        layer,
        desired,
        source,
        fragment: { ...fragmentDelta(accumulated, source), ...(variants.length === 0 ? {} : { variants }) },
      });
    } else {
      const { user: below } = previous;
      const always = fragmentDelta(below.always, user.always);
      // Compare what the files load to under each condition, so a removal stays under it too.
      const variants = conditional(
        new Set([...below.byCondition.keys(), ...user.byCondition.keys()]),
        (when) => {
          const shared = [
            parts.base,
            ...parts.conditional.flatMap((variant) => (variant.when === when ? [variant.config] : [])),
          ];
          const at = ({ always, byCondition }: typeof user) => [always, byCondition.get(when) ?? {}];
          return fragmentDelta(
            mergeLandofiles([...shared, ...at(below), always]),
            mergeLandofiles([...shared, ...at(user)]),
          );
        },
      );
      planned.push({
        layer,
        desired,
        fragment: {
          ...overlay(fragmentDelta(recipeParts(previous.recipe).base, parts.base), always),
          ...(variants.length === 0 ? {} : { variants }),
        },
      });
    }
    previous = { recipe, user };
  }
  return planned;
};
