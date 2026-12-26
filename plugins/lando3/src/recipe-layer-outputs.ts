import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  isLandofileOverride,
  isLandofileReset,
  isMergeDirective,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
  resolveLayerMergeRule,
} from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateOutput, LandofileLayer } from "@lando/sdk/schema";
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
import { type ConvertedLayer, followEstablishedVariants, settingsNow } from "./established-variants.ts";
import { lando3LoginOf } from "./lando3-defaults.ts";
import { fragmentDelta, planLayerDeltas } from "./layer-delta.ts";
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
import { type V4Wire, asList, isRecipeExpression, mapping } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";
import { spanOf } from "./service-diagnostics.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";

interface RecipeLayerOutputPlan {
  readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
}

/** Files above the one that holds the recipe hold what they add to the documents below them. */
const planEstablishedLayers = (
  layers: readonly LandofileLayer[],
  established: ReadonlyArray<EstablishedLayer>,
  lowered: LoweredRecipes,
  authored: ReadonlyArray<LoweredServicePrefix>,
): readonly PlannedLayer[] => {
  const base = mergeLandofiles(established.map(({ fragment }) => fragment));
  let recipe: V4Wire = {};
  let own: V4Wire = {};
  return planLayerDeltas(
    base,
    layers.map((layer) => {
      const changed = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment;
      if (changed !== undefined) recipe = fragmentDelta(base, changed);
      own = authored.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? own;
      return { layer, desired: mergeLandofiles([base, recipe, own]) };
    }),
  );
};

const layerSettings = (
  layers: readonly LandofileLayer[],
  lowered: LoweredRecipes,
  authored: ReadonlyArray<LoweredServicePrefix>,
): readonly LayerSettings[] => {
  let recipe: V4Wire | undefined;
  let user: V4Wire = {};
  return layers.map((layer) => {
    recipe = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? recipe;
    user = authored.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? user;
    return { layer, recipe, authored: user };
  });
};

/** What a file takes away, as `reset()` at each path that `below` has a value at. */
const removalsFrom = (below: unknown, settings: unknown): V4Wire =>
  Object.fromEntries(
    Object.entries(mapping(settings)).flatMap(([key, value]) => {
      const held = mapping(below)[key];
      if (held === undefined) return [];
      if (isLandofileReset(value)) return [[key, value]];
      if (!isPlainRecord(value) || !isPlainRecord(held)) return [];
      const nested = removalsFrom(held, value);
      return Object.keys(nested).length === 0 ? [] : [[key, nested]];
    }),
  );

/** The recipe has nothing at a setting that only an earlier Lando 4 file holds, so its removal is lost there. */
const withEarlierRemovals = (
  planned: readonly PlannedLayer[],
  settings: readonly LayerSettings[],
  established: ReadonlyArray<EstablishedLayer>,
): readonly PlannedLayer[] => {
  if (established.length === 0) return planned;
  const base = mergeLandofiles(established.map(({ fragment }) => fragment));
  let before: V4Wire = {};
  return planned.map((entry) => {
    const { authored } = settings.find(({ layer }) => layer === entry.layer) ?? {};
    const removals = removalsFrom(base, authored);
    if (Object.keys(removals).length === 0) return entry;
    const added = fragmentDelta(before, removals);
    before = removals;
    return {
      ...entry,
      desired: withRemovals(entry.desired, removals),
      ...(entry.source === undefined ? {} : { source: withRemovals(entry.source, removals) }),
      fragment: withRemovals(entry.fragment, added),
    };
  });
};

/** A setting the recipe gives back stays. */
const withRemovals = (fragment: V4Wire, removals: V4Wire): V4Wire => ({
  ...fragment,
  ...Object.fromEntries(
    Object.entries(removals).flatMap(([key, value]) => {
      const held = fragment[key];
      if (held === undefined) return [[key, value]];
      return isPlainRecord(held) &&
        isPlainRecord(value) &&
        !isMergeDirective(held) &&
        !isMergeDirective(value)
        ? [[key, withRemovals(held, value)]]
        : [];
    }),
  ),
});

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
  if (name === undefined || section !== "services") return [path];
  const [field, ...rest] = setting;
  return [...(names.get(name) ?? []), name].flatMap((legacy) => {
    if (field === undefined) return [[section, legacy]];
    return field === "routes"
      ? [["proxy", legacy, ...rest]]
      : legacySettings(setting).flatMap((spelled) => [
          [section, legacy, "overrides", ...spelled],
          [section, legacy, ...spelled],
        ]);
  });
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
  const rule = resolveLayerMergeRule(LandofileShape, path);
  if (!rule.replacesRecord && isPlainRecord(value) && isPlainRecord(other))
    return Object.entries(value).flatMap(([key, child]) => conflicts(child, other[key], [...path, key]));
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

/** Lando 3 kept every file's own sections over recipe config, whichever file came last. Lando 4 does not. */
const replacedReviews = (
  written: readonly { readonly layer: LandofileLayer; readonly fragment: V4Wire }[],
  established: ReadonlyArray<EstablishedLayer>,
  recipe: V4Wire | undefined,
  fileAt: (layer: LandofileLayer) => LegacyFile,
): readonly ConfigTranslateDiagnostic[] => {
  const all = [...established, ...written].map(({ fragment }) => fragment);
  const options = mapping(mapping(mergeLandofiles(all).recipe).options);
  const settings = ({ recipe: _recipe, variants: _variants, name: _name, ...fragment }: V4Wire) => fragment;
  const below = settingsNow(
    established.map(({ fragment }) => fragment),
    options,
  );
  const valueAt = (value: unknown, path: readonly string[]) =>
    path.reduce<unknown>((current, key) => mapping(current)[key], value);
  const held = mergeLandofiles(established.map(({ fragment }) => fragment));
  const { id, options: optionsBelow } = mapping(held.recipe);
  const databaseBelow = mapping(mapping(held.services).database);
  const login = lando3LoginOf(
    isRecipeExpression(databaseBelow.type)
      ? { ...databaseBelow, type: mapping(optionsBelow).database }
      : databaseBelow,
    id,
  );
  /** Whether the recipe or conversion gave the earlier file this value, not its author. */
  const isGiven = (path: readonly string[]): boolean => {
    const value = valueAt(held, path);
    const [section, name, key, member = ""] = path;
    if (isRecipeExpression(value)) return true;
    if (section !== "services" || name !== "database") return false;
    return key === "ports"
      ? asList(value).every((port) => /^\d+$/u.test(String(port)))
      : key === "creds" && value === login[member];
  };
  return written.flatMap(({ layer, fragment }) =>
    reviewSettings(
      conflicts(settings(settingsNow([fragment], options)), below, []).filter(
        (path) => !equal(valueAt(below, path), valueAt(recipe, path), path) && !isGiven(path),
      ),
      fileAt(layer),
      (setting) => ({
        message: `An earlier file already sets ${setting}, and this value now replaces it. Lando 3 kept the earlier value unless it came from config too.`,
        remediation: `If the earlier value should win, remove ${setting} from this converted file.`,
      }),
      ({ keyPath }) => keyPath[0] === "config" && keyPath.length > 1,
    ),
  );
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
  const layers = new Map(folded.map(({ targetLayer, sourceIds }) => [targetLayer, sourceIds] as const));
  for (const { targetLayer, sourceIds } of authored) {
    layers.set(targetLayer, [...new Set([...(layers.get(targetLayer) ?? []), ...sourceIds])]);
  }
  const own = [...layers.keys()].sort((a, b) => landofileLayerRank(a) - landofileLayerRank(b));
  const fileAt = (layer: LandofileLayer): LegacyFile => ({
    view: folded.find(({ targetLayer }) => targetLayer === layer),
    names: authored.find(({ targetLayer }) => targetLayer === layer)?.legacyNames ?? new Map(),
  });
  const settings = lowered.live ? layerSettings(own, lowered, authored) : [];
  const replayed = lowered.live
    ? yield* replayDecodedDeltas(
        withEarlierRemovals(planLiveRecipeLayers(settings), settings, established),
        "select-variants",
        established,
      )
    : yield* replayDecodedDeltas(
        planEstablishedLayers(own, established, lowered, authored),
        "fold",
        established,
      );
  const hidden = hiddenVariantSettings(settings, replayed).flatMap((setting) =>
    hiddenVariantReview(setting, fileAt(setting.layer)),
  );
  // Live files already keep the recipe's conditions, so only an established file's own are left to follow.
  const written: readonly ConvertedLayer[] =
    lowered.live && !established.some(({ fragment }) => fragment.variants !== undefined)
      ? replayed
      : followEstablishedVariants(
          established,
          replayed.map(({ layer, fragment }) => ({
            layer,
            fragment,
            authored:
              authored.findLast(
                ({ targetLayer }) => landofileLayerRank(targetLayer) <= landofileLayerRank(layer),
              )?.fragment ?? {},
          })),
        );
  const ungated = [
    ...ungatedSettings(settings),
    ...written.flatMap(({ layer, ungated = [] }) => ungated.map((reference) => ({ ...reference, layer }))),
  ].flatMap((reference) => ungatedReview(reference, fileAt(reference.layer)));
  const outputs: ConfigTranslateOutput[] = [];
  const orderOverrides: ConfigTranslateDiagnostic[] = [];
  for (const [index, { layer, fragment }] of written.entries()) {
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
    const tooling = replayed[index]?.fragment.tooling;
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
          : (folded.find(({ targetLayer }) => targetLayer === layer)?.sourceIds ?? []),
    });
  }
  return {
    outputs,
    diagnostics: dedupeDiagnostics([
      ...lowered.diagnostics,
      ...orderOverrides,
      ...hidden,
      ...ungated,
      ...replacedReviews(written, established, lowered.established, fileAt),
    ]),
  };
});
