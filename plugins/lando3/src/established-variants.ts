/**
 * Keep a file converted over established Landofiles valid when their options change.
 *
 * The planner folds the established files to the document they resolve to now. A setting for a
 * service or task that only their variants define has to follow those variants, so it moves into this
 * file's own `variants` under the same condition.
 */
import { isMergeDirective, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import type { LandofileLayer } from "@lando/sdk/schema";
import {
  type UngatedReference,
  conditionalSettings,
  ownServices,
  settingsInForce,
} from "./conditional-settings.ts";
import { equal, sorted } from "./layer-delta-values.ts";
import { type V4Wire, definesService, mapping } from "./lowering-contract.ts";
import { recipeValue } from "./recipe-prefix-facts.ts";

export interface ConvertedLayer {
  readonly layer: LandofileLayer;
  readonly fragment: V4Wire;
  /** The complete converted settings through this layer, or `undefined` for an established file. */
  readonly authored: V4Wire | undefined;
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
 * A file's settings by their condition, each beside what the files that load after it set then. Settings
 * for an option that is off compare only with settings under that same condition.
 */
export const settingsUnder = (
  file: V4Wire,
  above: readonly V4Wire[],
  options: V4Wire,
): readonly { readonly config: V4Wire; readonly over: V4Wire }[] => {
  const { variants, ...own } = file;
  const parts = above.map(layerParts);
  return [{ when: undefined, config: own }, ...layerParts({ variants }).entries].map(({ when, config }) => ({
    config,
    over: mergeLandofiles([
      ...parts.flatMap(({ unconditional }) => unconditional),
      ...parts.flatMap(({ conditional }) =>
        conditional
          .filter(
            (entry) => entry.when === when || (mayApply(when, options) && mayApply(entry.when, options)),
          )
          .map((entry) => entry.config),
      ),
    ]),
  }));
};

/** Settings these files add only when an option that is off now is turned on. */
export const settingsWhenOn = (
  files: readonly V4Wire[],
  options: V4Wire,
): readonly { readonly when: string; readonly config: V4Wire }[] =>
  files.flatMap((file) => layerParts(file).conditional).filter(({ when }) => !mayApply(when, options));

export const followEstablishedVariants = (layers: readonly ConvertedLayer[]): readonly ConvertedLayer[] => {
  const options = optionsOf(layers.map(({ fragment }) => fragment));
  const resolve = (files: readonly ConvertedLayer[]) =>
    settingsNow(
      files.map(({ fragment }) => fragment),
      options,
    );
  const result = [...layers];
  for (const [index, current] of layers.entries()) {
    if (current.authored === undefined) continue;
    const others = result.filter((_, other) => other !== index);
    const definitions = {
      base: mergeLandofiles(others.flatMap(({ fragment }) => layerParts(fragment).unconditional)),
      variants: others
        .flatMap(({ fragment }) => layerParts(fragment).conditional)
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
