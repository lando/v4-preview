/**
 * Keep a file converted over established Landofiles valid when their options change.
 *
 * The planner folds the established files to the document they resolve to now. A setting for a
 * service or task that only their variants define has to follow those variants, so it moves into this
 * file's own `variants` under the same condition.
 */
import { isLandofileOverride, isMergeDirective, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import type { LandofileLayer } from "@lando/sdk/schema";
import {
  type UngatedReference,
  conditionalSettings,
  ownServices,
  settingsInForce,
} from "./conditional-settings.ts";
import { fragmentDelta } from "./layer-delta.ts";
import { equal, sorted } from "./layer-delta-values.ts";
import { type V4Wire, definesService, mapping } from "./lowering-contract.ts";
import type { EstablishedLayer } from "./recipe-lowering.ts";
import { recipeValue } from "./recipe-prefix-facts.ts";

export interface ConvertedLayer {
  readonly layer: LandofileLayer;
  readonly fragment: V4Wire;
  /** The complete converted settings through this layer. */
  readonly authored?: V4Wire;
  readonly ungated?: readonly UngatedReference[];
}

const layerParts = ({ variants, ...own }: V4Wire) => {
  const entries = (Array.isArray(variants) ? variants.filter(isPlainRecord) : []).map(({ when, config }) => ({
    when,
    config: mapping(config),
  }));
  return {
    entries,
    /** Settings no condition guards. */
    unconditional: [own, ...entries.flatMap(({ when, config }) => (when === undefined ? [config] : []))],
    conditional: entries.flatMap(({ when, config }) => (typeof when === "string" ? [{ when, config }] : [])),
  };
};

/** Write out a service the file defines itself, which the delta shortened to its differences. */
const withCompleteServices = (fragment: V4Wire, authored: V4Wire, names: ReadonlySet<string>): V4Wire => {
  const complete = Object.entries(mapping(authored.services)).filter(([name, service]) => {
    const written = mapping(fragment.services)[name];
    return names.has(name) && definesService(service) && isPlainRecord(written) && !isMergeDirective(written);
  });
  return complete.length === 0
    ? fragment
    : { ...fragment, services: { ...mapping(fragment.services), ...Object.fromEntries(complete) } };
};

// A condition recipe options cannot decide, such as one that reads `env`, may hold.
const mayApply = (when: unknown, options: V4Wire) =>
  when === undefined || recipeValue(when, options) !== false;

const optionsOf = (fragments: readonly V4Wire[]): V4Wire =>
  mapping(mapping(mergeLandofiles(fragments).recipe).options);

/** What these files set at the current options. */
export const settingsNow = (files: readonly V4Wire[], options: V4Wire = optionsOf(files)): V4Wire =>
  mergeLandofiles(
    files.flatMap(({ variants, ...own }) => [
      own,
      ...layerParts({ variants })
        .entries.filter(({ when }) => mayApply(when, options))
        .map(({ config }) => config),
    ]),
  );

/**
 * Add settings the fragment leaves out. What it already says stays, except that a list the file replaces also
 * has to replace the one a variant has.
 */
const withMissing = (fragment: V4Wire, settings: V4Wire, authored: V4Wire): V4Wire => ({
  ...fragment,
  ...Object.fromEntries(
    Object.entries(settings).flatMap(([key, value]) => {
      const written = fragment[key];
      const isReplaced = isLandofileOverride(authored[key]) && Array.isArray(written);
      if (written === undefined || isReplaced) return [[key, value]];
      return [written, value].every((side) => isPlainRecord(side) && !isMergeDirective(side))
        ? [[key, withMissing(mapping(written), mapping(value), mapping(authored[key]))]]
        : [];
    }),
  ),
});

/**
 * A file's own settings win over the variants below it. The delta leaves out one that only repeats what the
 * files below say outside their variants, so write it where any variant would change it.
 */
const overVariants = (
  known: readonly V4Wire[],
  layers: readonly ConvertedLayer[],
  options: V4Wire,
): readonly ConvertedLayer[] => {
  const lower = [...known];
  return layers.map((layer) => {
    const { authored = {} } = layer;
    const now = settingsNow(lower, options);
    const possible = [
      now,
      ...lower
        .flatMap((file) => layerParts(file).conditional)
        .map(({ config }) => mergeLandofiles([now, config])),
    ];
    const fragment = possible.reduce(
      (written, below) =>
        withMissing(written, fragmentDelta(below, mergeLandofiles([below, authored])), authored),
      layer.fragment,
    );
    lower.push(fragment);
    return { ...layer, fragment };
  });
};

export const followEstablishedVariants = (
  established: readonly EstablishedLayer[],
  converted: readonly ConvertedLayer[],
): readonly ConvertedLayer[] => {
  const known = established.map(({ fragment }) => fragment);
  const options = optionsOf([...known, ...converted.map(({ fragment }) => fragment)]);
  const layers = overVariants(known, converted, options);
  const resolve = (files: readonly ConvertedLayer[]) =>
    settingsNow([...known, ...files.map(({ fragment }) => fragment)], options);
  const result = [...layers];
  for (const [index, current] of layers.entries()) {
    if (current.authored === undefined) continue;
    const others = [
      ...known,
      ...result.filter((_, other) => other !== index).map(({ fragment }) => fragment),
    ];
    const definitions = {
      base: mergeLandofiles(others.flatMap((fragment) => layerParts(fragment).unconditional)),
      variants: others
        .flatMap((fragment) => layerParts(fragment).conditional)
        .map((variant) => ({ ...variant, selected: mayApply(variant.when, options) })),
    };
    if (definitions.variants.length === 0) continue;
    const variantServices = new Set(
      definitions.variants
        .flatMap(({ config }) => Object.keys(mapping(config.services)))
        .filter((name) => !definesService(mapping(definitions.base.services)[name])),
    );
    const { variants, ...own } = current.fragment;
    const settings = ownServices(withCompleteServices(own, current.authored, variantServices), definitions);
    const { always, byCondition, ungated } = conditionalSettings(settings, definitions);
    const held = Array.isArray(variants) ? variants : [];
    const entries = [
      ...held,
      ...[...byCondition].map(([when, config]) => ({ when, config: sorted(config) })),
    ];
    const next = {
      ...current,
      fragment: { ...always, ...(entries.length === 0 ? {} : { variants: entries }) },
      ungated,
    };
    const now = {
      ...current,
      fragment: {
        ...settingsInForce(settings, definitions),
        ...(held.length === 0 ? {} : { variants: held }),
      },
    };
    // Moving a setting must not change what the files resolve to now; otherwise leave it in place.
    if (equal(resolve(result.with(index, now)), resolve(result.with(index, next)))) result[index] = next;
  }
  return result;
};
