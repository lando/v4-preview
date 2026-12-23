import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  configTranslateOutputServices,
  decodeLandofileAuthoringLayer,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type {
  ConfigTranslateDetectInput,
  ConfigTranslateDocument,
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

import { completeLando3CommitSet } from "./commit-set.ts";
import { withConfigSettings } from "./config-settings.ts";
import {
  LANDO3_TRANSLATOR_ID,
  type Lando3Source,
  type Lando3TranslatorPorts,
  lando3SourceLayerOrder,
  lando3TargetLayer,
} from "./contract.ts";
import { detectLando3, isAppRootLando3Layer, sourceLayerForDocument } from "./detect.ts";
import { dedupeDiagnostics, orderDiagnostics } from "./diagnostics.ts";
import { conversionGroups, foldToTargetLayers, legacyPrefixViews } from "./effective-views.ts";
import { emptySectionDiagnostics } from "./empty-sections.ts";
import { establishedRecipe } from "./established-recipe.ts";
import { hasSettings, recipeNamedLater, rejectLando4Files, rejectUnselected } from "./lando4-sources.ts";
import { mergeLegacySources, mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import { legacyReferenceDiagnostics } from "./legacy-references.ts";
import { lowerAppNames } from "./lower-top-level.ts";
import { decodeLando3Landofile } from "./model.ts";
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

const establishedLayers = (
  fragments: ReadonlyArray<{ readonly layerId: LandofileLayer; readonly fragment: unknown }>,
  layers: ReadonlyArray<ConfigTranslateDocument>,
): ReadonlyArray<EstablishedLayer> =>
  [...fragments]
    .sort((left, right) => landofileLayerRank(left.layerId) - landofileLayerRank(right.layerId))
    .flatMap((fragment): EstablishedLayer[] => {
      if (!isPlainRecord(fragment.fragment)) return [];
      return [
        {
          layer: fragment.layerId,
          sourceIds: layers
            .filter((document) => lando3TargetLayer(sourceLayerForDocument(document)) === fragment.layerId)
            .map((document) => document.sourceId),
          fragment: withoutAppName(fragment.fragment),
        },
      ];
    });

/** Convert files with no converted file between them on top of the converted ones around them. */
const convertGroup = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  input: ConfigTranslateDocumentSetInput,
  sources: readonly Lando3Source[],
  fallback: ConfigTranslateSourceId,
): Effect.fn.Return<ConfigTranslateResult, ConfigTranslateError> {
  let lower: Readonly<Record<string, unknown>> = {};
  const lowerFragments = yield* Effect.forEach(
    input.currentLowerV4Fragments.toSorted(
      (left, right) => landofileLayerRank(left.layerId) - landofileLayerRank(right.layerId),
    ),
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
        Effect.map((fragment) => ({ layerId: entry.layerId, fragment })),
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
  const established = establishedLayers(lowerFragments, input.documents);
  const writable = new Set<LandofileLayer>(input.writableLayerIds);
  const merged = mergeLegacySources(sources);
  const prefixes = legacyPrefixViews(sources);
  const folded = foldToTargetLayers(prefixes);
  const lowered = yield* lowerRecipeViews(ports, folded, established);
  const facts = new Map(
    [...established.map(({ layer }) => layer), ...folded.map(({ targetLayer }) => targetLayer)].map(
      (layer) => [layer, recipePrefixFacts(layer, established, lowered, ports.recipeOptions)] as const,
    ),
  );
  const settled = withConfigSettings(
    folded,
    { establishedId: establishedRecipe(lower)?.provenance.id, covered: lowered.covered },
    ports.recipeOptions,
  );
  const authored = lowerServiceViews(settled.views, ports.serviceFacts, facts);
  const decoded = decodeLando3Landofile(mergedToPlain(merged));

  const planned = yield* recipeLayerOutputs(
    settled.views,
    lowered,
    lowerAppNames(sources, writable),
    established,
    authored.prefixes,
  );
  const missing = planned.required.filter((layer) => !writable.has(layer));
  if (input.mode === "single-layer" && missing.length > 0) {
    return yield* Effect.fail(
      translateError(
        "The conversion needs edits outside the writable layers.",
        `This layer's conversion also needs edits to ${missing.join(", ")}; run the full conversion instead of --file.`,
      ),
    );
  }
  const recipePresent =
    establishedRecipe(lower) !== undefined || folded.some((view) => view.recipe !== undefined);
  const diagnostics = [
    ...topLevelDispositions(merged, fallback),
    ...legacyReferenceDiagnostics(merged, fallback),
    ...(recipePresent ? [] : orphanConfigDiagnostic(merged, fallback)),
    ...emptySectionDiagnostics(prefixes, established, authored.prefixes),
    ...planned.diagnostics,
    ...settled.diagnostics,
    ...authored.diagnostics,
    ...prefixes.flatMap(({ merged }) =>
      unknownKeyDiagnostics(decodeLando3Landofile(mergedToPlain(merged)).unknownKeys, merged, fallback),
    ),
    ...unknownKeyDiagnostics(decoded.unknownKeys, merged, fallback),
  ];

  const { outputs, deletions } = completeLando3CommitSet(
    sources,
    planned.outputs,
    diagnostics.some(({ kind }) => kind === "unsupported"),
  );
  const outputServices = configTranslateOutputServices(input.currentLowerV4Fragments, outputs);
  const legacy = mergedToPlain(merged);
  const authoredServices = isPlainRecord(legacy) && isPlainRecord(legacy.services) ? legacy.services : {};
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
  return { outputs, diagnostics, deletions, expectations };
});

/**
 * Builds the frontend over host-supplied ports. Recipe decomposition arrives
 * this way so the package never grows a second recipe expansion, and redaction
 * arrives this way so a host can widen it with values only the host knows.
 */
export const makeLando3ConfigTranslator = (ports: Lando3TranslatorPorts): ConfigTranslatorShape => {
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

      const layers = input.documents.filter(isAppRootLando3Layer);
      const converted = new Set(input.currentLowerV4Fragments.map(({ layerId }) => layerId));
      const lastRank =
        input.mode === "full"
          ? Number.POSITIVE_INFINITY
          : Math.max(...input.writableLayerIds.map(landofileLayerRank));
      const isSelected = ({ sourceId }: { readonly sourceId: ConfigTranslateSourceId }) =>
        input.mode === "full" || input.selectedSourceIds.includes(sourceId);
      const parsed = yield* Effect.forEach(
        layers.filter((document) => {
          const layer = lando3TargetLayer(sourceLayerForDocument(document));
          return landofileLayerRank(layer) <= lastRank && !converted.has(layer);
        }),
        parseSource(ports),
      );
      yield* rejectLando4Files(
        {
          sources: parsed,
          documents: layers,
          converted,
          // Every file after .lando.recipe.yml builds on its settings, so none converts before they move.
          needs: (source) =>
            isSelected(source) || (hasSettings(source) && lastRank > landofileLayerRank("dist")),
        },
        parseSource(ports),
      );
      yield* rejectUnselected(parsed, isSelected);
      const sources = parsed.filter((source) => source.layer !== "recipe" || isSelected(source));
      const [fallback] = layers;
      let result: ConfigTranslateResult = { outputs: [], diagnostics: [], deletions: [] };
      if (fallback === undefined) return result;
      const files = input.currentLowerV4Fragments.map(({ layerId, fragment }) => ({
        layer: layerId,
        hasRecipe: isPlainRecord(fragment) && establishedRecipe(fragment) !== undefined,
      }));
      for (const group of conversionGroups(sources, files)) {
        const next = yield* convertGroup(
          ports,
          {
            ...input,
            currentLowerV4Fragments: [
              ...input.currentLowerV4Fragments,
              ...result.outputs.map(({ targetLayer, fragment }) => ({ layerId: targetLayer, fragment })),
            ],
          },
          group,
          fallback.sourceId,
        );
        result = {
          outputs: [...result.outputs, ...next.outputs],
          diagnostics: [...result.diagnostics, ...next.diagnostics],
          deletions: [...result.deletions, ...next.deletions],
          expectations: [
            ...(result.expectations ?? []).filter(
              ({ service }) => !next.expectations?.some((expectation) => expectation.service === service),
            ),
            ...(next.expectations ?? []),
          ],
        };
      }
      if (
        !files.some(({ hasRecipe }) => hasRecipe) &&
        result.diagnostics.some(({ kind }) => kind === "unsupported")
      ) {
        const refusal = yield* recipeNamedLater(sources, layers, parseSource(ports));
        if (refusal !== undefined) return yield* Effect.fail(refusal);
      }
      const ranks = new Map(sources.map((source) => [source.sourceId, lando3SourceLayerOrder(source.layer)]));
      return {
        ...result,
        outputs: result.outputs.toSorted(
          (left, right) => landofileLayerRank(left.targetLayer) - landofileLayerRank(right.targetLayer),
        ),
        diagnostics: orderDiagnostics(
          dedupeDiagnostics(result.diagnostics),
          (sourceId) => ranks.get(sourceId) ?? 0,
        ),
      };
    }),
  };
};
