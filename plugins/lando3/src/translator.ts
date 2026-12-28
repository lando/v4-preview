import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  configTranslateOutputServices,
  decodeLandofileAuthoringLayer,
  decodeLandofileSourceValue,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type {
  ConfigTranslateDetectInput,
  ConfigTranslateDocumentSetInput,
  ConfigTranslateInput,
  ConfigTranslateResult,
  ConfigTranslateSourceId,
  LandofileLayer,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative, ServiceName } from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
/**
 * The `lando3` config translator.
 *
 * Decode-only: it reads one core-ordered Lando 3 document set and lowers it to
 * Lando 4 authoring fragments. There is no `encode` arm, so nothing here can
 * write a Lando 3 file.
 *
 * The frontend owns foreign parsing and foreign merge; core owns discovery,
 * ordering, validation, and mutation. Nothing in this module opens a file,
 * follows a reference, resolves a tag, plans, or contacts a provider.
 *
 * Every key is diagnosed; nothing is silently omitted. Global-only keys have
 * explicit dispositions, and unknown keys are dropped by the model. Diagnostic
 * kind determines whether conversion is blocked.
 */
import { Effect, Schema } from "effect";
import { typeId } from "./catalog.ts";
import { completeLando3CommitSet } from "./commit-set.ts";
import { configSettingOf, withConfigSettings, withLando3Versions } from "./config-settings.ts";
import {
  LANDO3_TRANSLATOR_ID,
  type Lando3Source,
  type Lando3TranslatorPorts,
  lando3TargetLayer,
} from "./contract.ts";
import { conversionScope } from "./conversion-scope.ts";
import { detectLando3 } from "./detect.ts";
import { dedupeDiagnostics, orderDiagnostics } from "./diagnostics.ts";
import { foldToTargetLayers, legacyPrefixViews } from "./effective-views.ts";
import { emptySectionDiagnostics } from "./empty-sections.ts";
import { establishedRecipe } from "./established-recipe.ts";
import { settingsNow } from "./established-variants.ts";
import { type AppFile, readAppFiles } from "./file-dialects.ts";
import { mergeLegacySources, mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { legacyReferenceDiagnostics } from "./legacy-references.ts";
import { lowerAppNames } from "./lower-top-level.ts";
import { decodeLando3Landofile } from "./model.ts";
import { type SourceMoves, withSourceLayouts } from "./output-layout.ts";
import { phpExtensionReviews } from "./php-extension-review.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { recipeLayerOutputs } from "./recipe-layer-outputs.ts";
import { type EstablishedLayer, lowerRecipeViews } from "./recipe-lowering.ts";
import { recipePrefixFacts } from "./recipe-prefix-facts.ts";
import { lowerServiceViews } from "./service-lowering.ts";
import {
  orphanConfigDiagnostic,
  topLevelDispositions,
  unknownKeyDiagnostics,
} from "./top-level-dispositions.ts";
import { parseSource, translateError } from "./translator-source.ts";

const withoutAppName = (fragment: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
  const { name: _name, ...rest } = fragment;
  return rest;
};

type ConversionFiles = {
  readonly sources: readonly Lando3Source[];
  readonly fallback: ConfigTranslateSourceId;
  readonly kept: readonly AppFile[];
};

/** Convert these files on top of the Lando 4 files below them. */
const convertFiles = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  input: ConfigTranslateDocumentSetInput,
  { sources, fallback, kept }: ConversionFiles,
): Effect.fn.Return<
  { readonly result: ConfigTranslateResult; readonly moves: SourceMoves },
  ConfigTranslateError
> {
  let lower: Readonly<Record<string, unknown>> = {};
  const lowest = Math.min(...sources.map(({ layer }) => landofileLayerRank(lando3TargetLayer(layer))));
  const established = yield* Effect.forEach(
    input.currentLowerV4Fragments
      .filter(({ layerId }) => landofileLayerRank(layerId) < lowest)
      .toSorted((left, right) => landofileLayerRank(left.layerId) - landofileLayerRank(right.layerId)),
    (entry) =>
      Schema.decodeUnknownEffect(LandofileAuthoringFragment)(entry.fragment, {
        onExcessProperty: "error",
      }).pipe(
        Effect.flatMap((value) =>
          Schema.encodeEffect(LandofileAuthoringFragmentNative)(value, { onExcessProperty: "error" }),
        ),
        Effect.flatMap((value) => decodeLandofileAuthoringLayer(entry.layerId, value, lower)),
        Effect.tap((value) =>
          Effect.sync(() => {
            lower = mergeLandofiles([lower, value]);
          }),
        ),
        Effect.map(
          (fragment): EstablishedLayer => ({
            layer: entry.layerId,
            fragment: withoutAppName(fragment),
          }),
        ),
        mapFailures(
          (cause) =>
            new ConfigTranslateError({
              message: "Invalid established Landofile fragment.",
              cause,
              remediation:
                "Repair the established v4 Landofile fragment so it validates, then retry conversion.",
            }),
        ),
      ),
  );
  const writable = new Set<LandofileLayer>(input.writableLayerIds);
  const merged = mergeLegacySources(sources);
  const prefixes = legacyPrefixViews(sources);
  const establishedId = establishedRecipe(lower)?.provenance.id;
  const below = {
    recipeId: establishedId,
    settings: settingsNow(established.map(({ fragment }) => fragment)),
  };
  const versioned = withLando3Versions(foldToTargetLayers(prefixes), below, ports);
  const folded = versioned.views;
  const lowered = yield* lowerRecipeViews(ports, folded, established);
  const facts = new Map(
    [...established.map(({ layer }) => layer), ...folded.map(({ targetLayer }) => targetLayer)].map(
      (layer) => [layer, recipePrefixFacts(layer, established, lowered, ports.recipeOptions)] as const,
    ),
  );
  const settled = withConfigSettings(folded, below, ports.recipeOptions);
  const authored = lowerServiceViews(settled.views, ports.serviceFacts, facts);
  const decoded = decodeLando3Landofile(mergedToPlain(merged));

  const planned = yield* recipeLayerOutputs(
    settled.views,
    lowered,
    lowerAppNames(sources, writable),
    established,
    authored.prefixes,
  );
  const recipePresent = establishedId !== undefined || folded.some((view) => view.recipe !== undefined);
  const diagnostics = [
    ...topLevelDispositions(merged, fallback),
    ...legacyReferenceDiagnostics(merged, fallback),
    ...(recipePresent ? [] : orphanConfigDiagnostic(merged, fallback)),
    ...emptySectionDiagnostics(prefixes, established, authored.prefixes),
    ...planned.diagnostics,
    ...versioned.diagnostics,
    ...settled.diagnostics,
    ...authored.diagnostics,
    ...prefixes.flatMap(({ merged }) =>
      unknownKeyDiagnostics(decodeLando3Landofile(mergedToPlain(merged)).ignoredKeys, merged, fallback),
    ),
    ...unknownKeyDiagnostics(decoded.ignoredKeys, merged, fallback),
  ];

  const { outputs, deletions } = completeLando3CommitSet(
    sources,
    planned.outputs,
    diagnostics.some(({ kind }) => kind === "unsupported"),
  );
  const outputServices = configTranslateOutputServices(input.currentLowerV4Fragments, outputs);
  const legacy = mergedToPlain(merged);
  const authoredServices = isPlainRecord(legacy) && isPlainRecord(legacy.services) ? legacy.services : {};
  // Unlike lowering, the review also sees readable Lando 4 files above the ones being converted.
  const convertedLayers = new Set(sources.map(({ layer }) => lando3TargetLayer(layer)));
  const legacyLayers = new Set(kept.flatMap(({ dialect, layer }) => (dialect === "lando3" ? [layer] : [])));
  const reviewLayers = [
    ...input.currentLowerV4Fragments
      .filter(({ layerId }) => !convertedLayers.has(layerId) && !legacyLayers.has(layerId))
      .map(({ layerId, fragment }) => ({
        layer: layerId,
        fragment: mapping(decodeLandofileSourceValue(fragment)),
      })),
    ...planned.written,
  ].sort((a, b) => landofileLayerRank(a.layer) - landofileLayerRank(b.layer));
  const [onlyOutput] = outputs;
  const extensionReviews = phpExtensionReviews({
    phpExtensions: ports.serviceFacts.php?.phpExtensions,
    merged,
    layers: reviewLayers.map(({ fragment }) => fragment),
    authored: authored.convertedServices,
    recipeCandidates: lowered.phpCandidates,
    legacyServices: authoredServices,
    writableCanonical:
      input.mode === "full" &&
      outputs.length === 1 &&
      reviewLayers.length === 1 &&
      onlyOutput?.targetLayer === "canonical" &&
      writable.has("canonical") &&
      isPlainRecord(onlyOutput.fragment)
        ? mapping(decodeLandofileSourceValue(onlyOutput.fragment))
        : undefined,
  });
  const recipeSource = occurrencesAt(merged, ["recipe"]).at(-1)?.sourceId ?? fallback;
  const expectations = [
    ...authored.expectations,
    ...[
      ...new Set(
        [...facts].flatMap(([layer, { services }]) =>
          established.some((known) => known.layer === layer) ? [] : [...services.keys()],
        ),
      ),
    ]
      .filter((name) => !Object.hasOwn(authoredServices, name))
      .map((name) => ({
        _tag: "PersistedHome" as const,
        sourceId: recipeSource,
        keyPath: ["recipe"],
        service: ServiceName.make(name),
      })),
  ].filter(({ service }) => outputServices.has(service));
  const webServers = new Map<string, string[]>();
  const addWebServer = (php: string, name: string) => {
    const names = webServers.get(php) ?? [];
    if (!names.includes(name)) webServers.set(php, [...names, name]);
  };
  for (const { nginxFrontends } of facts.values())
    for (const [php, names] of nginxFrontends) for (const name of names) addWebServer(php, name);
  for (const { fragment } of authored.prefixes)
    for (const [name, service] of Object.entries(mapping(fragment.services))) {
      const { backend, type } = mapping(service);
      if (typeId(type) === "nginx" && typeof backend === "string") addWebServer(backend, name);
    }
  const moves: SourceMoves = {
    webServers,
    configSetting: configSettingOf(folded, establishedId, ports.recipeOptions),
    renames: new Map(
      authored.prefixes.map(({ targetLayer, legacyNames }) => [
        targetLayer,
        new Map(
          [...legacyNames].flatMap(([name, [legacy]]) => (legacy === undefined ? [] : [[legacy, name]])),
        ),
      ]),
    ),
  };
  return {
    result: { outputs, diagnostics: [...diagnostics, ...extensionReviews], deletions, expectations },
    moves,
  };
});

/** Lando 4's php type has no default version of its own. The recipes' default is the one Lando 4 suggests. */
const withPhpDefault = (ports: Lando3TranslatorPorts): Lando3TranslatorPorts => {
  const { php } = ports.serviceFacts;
  const defaultVersion = ports.recipeOptions.get("lamp")?.defaults.php;
  return php === undefined || typeof defaultVersion !== "string"
    ? ports
    : { ...ports, serviceFacts: { ...ports.serviceFacts, php: { ...php, defaultVersion } } };
};

/**
 * Builds the frontend over host-supplied ports. Recipe decomposition arrives
 * this way so the package never grows a second recipe expansion, and redaction
 * arrives this way so a host can widen it with values only the host knows.
 */
export const makeLando3ConfigTranslator = (host: Lando3TranslatorPorts): ConfigTranslatorShape => {
  const ports = withPhpDefault(host);
  return {
    id: LANDO3_TRANSLATOR_ID,
    summary: "Lando 3 Landofile set decoder.",
    inputKinds: [LANDO3_TRANSLATOR_ID],

    detect: (input: ConfigTranslateDetectInput) => detectLando3(input),

    translate: Effect.fn("Lando3ConfigTranslator.translate")(function* (
      input: ConfigTranslateInput,
    ): Effect.fn.Return<ConfigTranslateResult, ConfigTranslateError> {
      if (input._tag === "recipe-request") {
        return yield* Effect.fail(
          translateError(
            "The Lando 3 frontend converts Landofile sets, not recipe requests.",
            "Select the recipe translator for a recipe request.",
          ),
        );
      }

      const files = yield* readAppFiles(input.documents);
      const { convert, notes } = yield* conversionScope(files, input);
      const [first] = convert;
      if (first === undefined) return { outputs: [], diagnostics: notes, deletions: [] };
      const sources = yield* Effect.forEach(convert, ({ document }) => parseSource(ports)(document));
      const { result, moves } = yield* convertFiles(ports, input, {
        sources,
        fallback: first.document.sourceId,
        kept: files.filter((file) => !convert.includes(file)),
      });
      const ranks = new Map(files.map(({ document }, index) => [document.sourceId, index]));
      return {
        ...result,
        outputs: withSourceLayouts(
          result.outputs,
          convert.map(({ document }) => document),
          // Another file's settings can make a setting mean nothing that this one uses.
          dedupeDiagnostics(result.diagnostics),
          moves,
        ),
        diagnostics: orderDiagnostics(
          dedupeDiagnostics([...notes, ...result.diagnostics]),
          (sourceId) => ranks.get(sourceId) ?? 0,
        ),
      };
    }),
  };
};
