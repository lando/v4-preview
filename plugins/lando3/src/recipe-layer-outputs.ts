import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
  resolveLayerMergeRule,
} from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateOutput,
  ConfigTranslateSourceId,
  LandofileLayer,
} from "@lando/sdk/schema";
import {
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileShape,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { UngatedReference } from "./conditional-settings.ts";
import type { LegacyOccurrence, MergedLegacyValue } from "./contract.ts";
import { dedupeDiagnostics, toolingOrderOverride } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import {
  type ConvertedLayer,
  followEstablishedVariants,
  settingsNow,
  settingsUnder,
  settingsWhenOn,
} from "./established-variants.ts";
import { type DesiredPrefix, fragmentDelta, planLayerDeltas } from "./layer-delta.ts";
import { type PlannedLayer, replayDecodedDeltas } from "./layer-delta-replay.ts";
import { equal, record, sorted } from "./layer-delta-values.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import {
  type HiddenVariantSetting,
  type LayerSettings,
  hiddenVariantSettings,
  planLiveRecipeLayers,
  ungatedSettings,
} from "./live-recipe-layers.ts";
import { type V4Wire, mapping } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";
import { spanOf } from "./service-diagnostics.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";

const byLayer = (left: { readonly layer: LandofileLayer }, right: { readonly layer: LandofileLayer }) =>
  landofileLayerRank(left.layer) - landofileLayerRank(right.layer);

interface RecipeLayerOutputPlan {
  readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly required: ReadonlyArray<LandofileLayer>;
}

/** Files beside the one that holds the recipe hold what they add to the documents below them. */
const planEstablishedLayers = (
  layers: readonly (readonly [LandofileLayer, readonly ConfigTranslateSourceId[]])[],
  input: {
    readonly lowered: LoweredRecipes;
    readonly established: ReadonlyArray<EstablishedLayer>;
    readonly authored: ReadonlyArray<LoweredServicePrefix>;
  },
): readonly PlannedLayer[] => {
  const { lowered, established, authored } = input;
  let base: V4Wire = {};
  let recipe: V4Wire = {};
  let own: V4Wire = {};
  let known: V4Wire = {};
  const prefixes = layers.map(([layer, sourceIds]): DesiredPrefix => {
    const file = established.find((item) => item.layer === layer)?.fragment;
    if (file !== undefined) {
      known = mergeLandofiles([known, file]);
      base = mergeLandofiles([base, recipe, own, file]);
      recipe = {};
      own = {};
      return { layer, sourceIds, existing: file, desired: base };
    }
    const changed = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment;
    if (changed !== undefined) recipe = fragmentDelta(known, changed);
    own = authored.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? own;
    return { layer, sourceIds, desired: mergeLandofiles([base, recipe, own]) };
  });
  const { emitted } = planLayerDeltas(prefixes);
  return prefixes.map(({ layer, desired }, index) => ({
    layer,
    desired,
    fragment: emitted[index]?.fragment ?? {},
  }));
};

/** Settings without what converted files below already say about services the recipe does not have. */
const withoutHeld = (
  settings: V4Wire,
  under: readonly EstablishedLayer[],
  { prefixes }: LoweredRecipes,
): V4Wire => {
  const { services: held } = mergeLandofiles(under.map(({ fragment }) => fragment));
  const { services } = settings;
  if (!isPlainRecord(held) || !isPlainRecord(services)) return settings;
  const recipe = new Set(
    prefixes.flatMap(({ fragment: { variants, ...base } }) =>
      [
        base,
        ...(Array.isArray(variants) ? variants.map((entry: unknown) => mapping(mapping(entry).config)) : []),
      ].flatMap((config) => Object.keys(mapping(config.services))),
    ),
  );
  const added = Object.entries(services).flatMap(([name, service]) => {
    if (!Object.hasOwn(held, name) || recipe.has(name)) return [[name, service] as const];
    const below = { services: { [name]: held[name] } };
    const delta = fragmentDelta(below, mergeLandofiles([below, { services: { [name]: service } }]));
    return Object.entries(mapping(delta.services));
  });
  const { services: _services, ...rest } = settings;
  return added.length === 0 ? rest : { ...rest, services: Object.fromEntries(added) };
};

const layerSettings = (
  layers: readonly (readonly [LandofileLayer, unknown])[],
  lowered: LoweredRecipes,
  authored: ReadonlyArray<LoweredServicePrefix>,
): readonly LayerSettings[] => {
  let recipe: V4Wire | undefined;
  let user: V4Wire = {};
  return layers.map(([layer]) => {
    recipe = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? recipe;
    user = authored.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? user;
    return { layer, recipe, authored: user };
  });
};

const BUILD_HOOKS = ["build", "build_as_root", "build_internal", "build_as_root_internal"];
const RUN_HOOKS = ["run", "run_as_root", "run_internal", "run_as_root_internal"];

/** Where a Lando 3 service could have written this converted setting. */
const legacySettings = (setting: readonly string[]): readonly (readonly string[])[] => {
  const [field, phase] = setting;
  switch (field) {
    case "composer":
      return [setting, ["composer_version"]];
    case "ports":
      return [setting, ["portforward"]];
    case "build":
      return phase === undefined
        ? [setting]
        : (phase === "app" ? RUN_HOOKS : BUILD_HOOKS).map((key) => [key]);
    default:
      return [setting];
  }
};

/** One layer's Lando 3 file, with the Lando 3 names of the services it converted. */
interface LegacyFile {
  readonly view: LegacyPrefixView | undefined;
  readonly names: ReadonlyMap<string, readonly string[]>;
}

const legacySpellings = (
  path: readonly string[],
  names: LegacyFile["names"],
): readonly (readonly string[])[] => {
  const [section = "", name, ...setting] = path;
  if (name === undefined || (section !== "services" && section !== "proxy")) return [path];
  return [...(names.get(name) ?? []), name].flatMap((legacy) =>
    section === "proxy" || setting.length === 0
      ? [[section, legacy, ...setting]]
      : legacySettings(setting).flatMap((spelled) => [
          [section, legacy, "overrides", ...spelled],
          [section, legacy, ...spelled],
        ]),
  );
};

/** The closest setting the Lando 3 file wrote to this converted one. */
const closestOccurrence = (path: readonly string[], { view, names }: LegacyFile) =>
  [
    ...[...path.keys()].flatMap((index) => legacySpellings(path.slice(0, path.length - index), names)),
    ["config"],
    ["recipe"],
    [],
  ]
    .map((candidate) => occurrencesAt(view?.merged, candidate).at(-1))
    .find((found) => found !== undefined);

const hiddenVariantReview = (
  { path, when }: HiddenVariantSetting,
  file: LegacyFile,
): ConfigTranslateDiagnostic[] => {
  const occurrence = closestOccurrence(path, file);
  if (occurrence === undefined) return [];
  return [
    {
      kind: "needs-review",
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      message: `This file removes ${formatValidationIssuePath(path)}. The recipe also sets it when ${when}, and the removal stays in force then too.`,
      remediation: `Before turning that option on, remove ${formatValidationIssuePath(path)} from the converted file.`,
    },
  ];
};

/** Settings where one converted file and another give different values, and only one can apply. */
const conflicts = (
  value: unknown,
  other: unknown,
  path: readonly string[],
): readonly (readonly string[])[] => {
  if (isLandofileOverride(value)) return conflicts(value.value, other, path);
  if (isLandofileOverride(other)) return conflicts(value, other.value, path);
  if (value === undefined || other === undefined || isLandofileReset(value) || isLandofileReset(other))
    return [];
  if (isPlainRecord(value) && isPlainRecord(other))
    return Object.entries(value).flatMap(([key, child]) => conflicts(child, other[key], [...path, key]));
  const rule = resolveLayerMergeRule(LandofileShape, path);
  const items = rule.descriptor.kind === "keyed" ? rule.entries(value) : undefined;
  const others = items === undefined ? undefined : rule.entries(other);
  if (items === undefined || others === undefined) return equal(value, other, path) ? [] : [path];
  const differs = items.some((item) =>
    others.some((entry) => rule.key(entry) === rule.key(item) && !equal(entry, item)),
  );
  return differs ? [path] : [];
};

const reviewSettings = (
  paths: readonly (readonly string[])[],
  file: LegacyFile,
  describe: (setting: string) => Required<Pick<ConfigTranslateDiagnostic, "message" | "remediation">>,
  isAbout: (occurrence: LegacyOccurrence) => boolean = () => true,
): readonly ConfigTranslateDiagnostic[] =>
  paths.flatMap((path) => {
    const closest = closestOccurrence(path, file);
    if (closest === undefined || !isAbout(closest)) return [];
    const text = describe(formatValidationIssuePath(path));
    // Lando 3 joined lists, so each file that added to one has settings at stake.
    const isList = valueAtPath(file.view?.merged, closest.keyPath.map(String))?.kind === "sequence";
    const places = isList ? occurrencesAt(file.view?.merged, closest.keyPath) : [closest];
    return places.map((occurrence) => ({
      kind: "needs-review" as const,
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      ...text,
    }));
  });

/** Settings of a converted file that a file already converted decides instead, or that it may not mean to. */
const crossFileReviews = (
  written: readonly { readonly layer: LandofileLayer; readonly fragment: V4Wire }[],
  established: ReadonlyArray<EstablishedLayer>,
  recipe: V4Wire | undefined,
  fileAt: (layer: LandofileLayer) => LegacyFile,
): readonly ConfigTranslateDiagnostic[] => {
  const options = mapping(mapping(mergeLandofiles(written.map(({ fragment }) => fragment)).recipe).options);
  const settings = ({ recipe: _recipe, variants: _variants, name: _name, ...fragment }: V4Wire) => fragment;
  return written
    .filter(({ layer }) => !established.some((item) => item.layer === layer))
    .flatMap(({ layer, fragment }) => {
      const rank = landofileLayerRank(layer);
      const files = (isAbove: boolean) =>
        established
          .filter((item) => landofileLayerRank(item.layer) > rank === isAbove)
          .map((item) => item.fragment);
      const replaced = settingsUnder(fragment, files(true), options).flatMap(({ config, over }) =>
        conflicts(settings(config), over, []),
      );
      const later = settingsWhenOn(files(true), options).flatMap(({ when, config }) =>
        conflicts(settings(fragment), config, [])
          .filter((path) => !replaced.some((other) => equal(other, path)))
          .map((path) => ({ when, path })),
      );
      const below = settingsNow(files(false), options);
      const valueAt = (value: unknown, path: readonly string[]) =>
        path.reduce<unknown>((current, key) => mapping(current)[key], value);
      const replacing = conflicts(settings(settingsNow([fragment], options)), below, []).filter(
        (path) => !equal(valueAt(below, path), valueAt(recipe, path), path),
      );
      return [
        ...reviewSettings(replaced, fileAt(layer), (setting) => ({
          message: `A file that loads after this one also sets ${setting}, so this value has no effect. If the recipe set it there, Lando 3 used this value instead.`,
          remediation: `To use it, set ${setting} in the later file instead.`,
        })),
        ...later.flatMap(({ when, path }) =>
          reviewSettings([path], fileAt(layer), (setting) => ({
            message: `A file that loads after this one also sets ${setting} when ${when}, and this value has no effect then.`,
            remediation: `Before turning that option on, set ${setting} in the later file instead.`,
          })),
        ),
        // Lando 3 kept every file's own sections over recipe config, whichever file came last.
        ...reviewSettings(
          replacing,
          fileAt(layer),
          (setting) => ({
            message: `An earlier file already sets ${setting}, and this value now replaces it. Lando 3 kept the earlier value unless it came from config too.`,
            remediation: `If the earlier value should win, remove ${setting} from this converted file.`,
          }),
          ({ keyPath }) => keyPath[0] === "config" && keyPath.length > 1,
        ),
      ];
    });
};

const valueAtPath = (
  value: MergedLegacyValue | undefined,
  path: readonly string[],
): MergedLegacyValue | undefined =>
  path.reduce<MergedLegacyValue | undefined>(
    (current, key) => (current?.kind === "mapping" ? current.entries.get(key) : undefined),
    value,
  );

/** Point at the authored step or dependency that keeps needing a service an option can remove. */
const ungatedReview = (
  { path, service, when }: UngatedReference,
  file: LegacyFile,
): readonly ConfigTranslateDiagnostic[] => {
  const merged = file.view?.merged;
  const [section = "", name = "", ...rest] = path;
  const step = section === "events";
  const setting = step ? rest : rest.slice(1);
  const parents: readonly (readonly string[])[] = step
    ? [["events", String(name)]]
    : ["overrides", "services"].map((nested) => ["services", String(name), nested, "depends_on"]);
  const condition = when.join(" or ");
  if (section === "tooling")
    return reviewSettings([["tooling", String(name), "service"]], file, () => ({
      message: `This task needs ${service}, which exists only when ${condition}. The task stays when that option changes, because it follows another one.`,
      remediation: `Before changing that option, change or remove ${formatValidationIssuePath(path)} in the converted file.`,
    }));
  // A lowered list can be shorter than the authored one, so accept only an entry that names the service.
  const isUse = (legacy: string) => legacy === service || file.names.get(service)?.[0] === legacy;
  const occurrence = parents
    .flatMap((parent) => {
      const value = mergedToPlain(valueAtPath(merged, parent));
      const names: readonly (readonly [readonly (string | number)[], string])[] = Array.isArray(value)
        ? value.flatMap((entry: unknown, index) => {
            const legacy = typeof entry === "string" ? entry : Object.keys(mapping(entry))[0];
            return legacy === undefined
              ? []
              : [[typeof entry === "string" ? [index] : [index, legacy], legacy]];
          })
        : Object.keys(mapping(value)).map((legacy) => [[legacy], legacy] as const);
      const uses = names.filter(([, legacy]) => isUse(legacy));
      const exact = uses.find(([at]) => at[0] === setting[0]) ?? uses[0];
      return exact === undefined ? [parent] : [[...parent, ...exact[0]], parent];
    })
    .map((candidate) => occurrencesAt(merged, candidate).at(-1))
    .find((found) => found !== undefined);
  if (occurrence === undefined) return [];
  return [
    {
      kind: "needs-review",
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      message: `This ${step ? "step" : "dependency"} needs ${service}, which exists only when ${condition}. It stays when that option changes, because moving it under that condition would change the list.`,
      remediation: `Before changing that option, remove ${service} from ${formatValidationIssuePath(path.slice(0, step ? 2 : 3))} in the converted file.`,
    },
  ];
};

export const recipeLayerOutputs: (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: LoweredRecipes,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established?: ReadonlyArray<EstablishedLayer>,
  authored?: ReadonlyArray<LoweredServicePrefix>,
) => Effect.Effect<RecipeLayerOutputPlan, ConfigTranslateError> = Effect.fnUntraced(function* (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: LoweredRecipes,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established: ReadonlyArray<EstablishedLayer> = [],
  authored: ReadonlyArray<LoweredServicePrefix> = [],
): Effect.fn.Return<RecipeLayerOutputPlan, ConfigTranslateError> {
  const layers = new Map([
    ...folded.map(({ targetLayer, sourceIds }) => [targetLayer, sourceIds] as const),
    ...established.map(({ layer, sourceIds }) => [layer, sourceIds] as const),
  ]);
  for (const { targetLayer, sourceIds } of authored) {
    layers.set(targetLayer, [...new Set([...(layers.get(targetLayer) ?? []), ...sourceIds])]);
  }
  const ordered = [...layers].sort(([a], [b]) => landofileLayerRank(a) - landofileLayerRank(b));
  const fileAt = (layer: LandofileLayer): LegacyFile => ({
    view: folded.find(({ targetLayer }) => targetLayer === layer),
    names: authored.find(({ targetLayer }) => targetLayer === layer)?.legacyNames ?? new Map(),
  });
  const isEstablished = (layer: LandofileLayer) => established.some((item) => item.layer === layer);
  const own = ordered.filter(([layer]) => !isEstablished(layer));
  const under = established.filter(({ layer }) =>
    own.some(([other]) => landofileLayerRank(layer) < landofileLayerRank(other)),
  );
  const settings = lowered.live
    ? layerSettings(
        own,
        lowered,
        authored.map((prefix) => ({ ...prefix, fragment: withoutHeld(prefix.fragment, under, lowered) })),
      )
    : [];
  const replayed = lowered.live
    ? yield* replayDecodedDeltas(planLiveRecipeLayers(settings), "select-variants", under)
    : yield* replayDecodedDeltas(planEstablishedLayers(ordered, { lowered, established, authored }), "fold");
  const hidden = hiddenVariantSettings(settings, replayed).flatMap((setting) =>
    hiddenVariantReview(setting, fileAt(setting.layer)),
  );
  const everything = lowered.live ? [...established, ...replayed].toSorted(byLayer) : replayed;
  // Live files already keep the recipe's conditions, so only a converted file's own are left to follow.
  const written =
    lowered.live && !established.some(({ fragment }) => fragment.variants !== undefined)
      ? everything
      : followEstablishedVariants(
          everything.map(({ layer, fragment }) => ({
            layer,
            fragment,
            authored: isEstablished(layer)
              ? undefined
              : (authored.findLast(
                  ({ targetLayer }) => landofileLayerRank(targetLayer) <= landofileLayerRank(layer),
                )?.fragment ?? {}),
          })),
        );
  const ungated = [
    ...ungatedSettings(settings),
    ...written.flatMap(
      ({ layer, ungated = [] }: { layer: LandofileLayer; ungated?: ConvertedLayer["ungated"] }) =>
        ungated.map((reference) => ({ ...reference, layer })),
    ),
  ].flatMap((reference) => ungatedReview(reference, fileAt(reference.layer)));
  const outputs: ConfigTranslateOutput[] = [];
  const orderOverrides: ConfigTranslateDiagnostic[] = [];
  for (const [index, { layer, fragment }] of written.entries()) {
    const known = established.find((item) => item.layer === layer);
    if (known !== undefined && equal(known.fragment, fragment)) continue;
    const name = names.find(({ targetLayer }) => targetLayer === layer);
    // The recipe's own variants are written as the recipe spells them.
    const { variants, ...settled } = fragment;
    const combined = {
      ...record(sorted({ ...settled, ...(isPlainRecord(name?.fragment) ? name.fragment : {}) })),
      ...(variants === undefined ? {} : { variants }),
    };
    if (Object.keys(combined).length === 0) continue;
    // A layer's sources are its whole prefix in layer order; the last one is the layer's own file.
    const sourceId = layers.get(layer)?.at(-1);
    const tooling = everything[index]?.fragment.tooling;
    if (sourceId !== undefined && isPlainRecord(tooling)) {
      for (const [task, entry] of Object.entries(tooling)) {
        if (!isPlainRecord(entry)) continue;
        for (const inputs of ["flags", "args"] as const) {
          if (isLandofileOverride(entry[inputs]))
            orderOverrides.push(toolingOrderOverride({ task, inputs, sourceId }));
        }
      }
    }
    const wire = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(combined, {
      onExcessProperty: "error",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(LandofileAuthoringFragment)(value, { onExcessProperty: "error" }),
      ),
      mapFailures(
        (cause) =>
          new ConfigTranslateError({
            message: `Invalid directive fragment at ${layer}.`,
            cause,
            remediation: `Correct the recipe directive fragment for layer ${layer} so it validates as Landofile authoring.`,
          }),
      ),
    );
    outputs.push({
      targetLayer: layer,
      fragment: wire,
      sourceIds:
        Object.keys(fragment).length === 0
          ? (name?.sourceIds ?? [])
          : (folded.find(({ targetLayer }) => targetLayer === layer)?.sourceIds ?? known?.sourceIds ?? []),
    });
  }
  return {
    outputs,
    diagnostics: dedupeDiagnostics([
      ...lowered.diagnostics,
      ...orderOverrides,
      ...hidden,
      ...ungated,
      ...crossFileReviews(written, established, lowered.established, fileAt),
    ]),
    required: [...new Set(outputs.map(({ targetLayer }) => targetLayer))],
  };
});
