import { basename, resolve } from "node:path";
import { assessTranslateExpectations } from "@lando/engine/planner/home-expectations";
import { classify } from "@lando/landofile/include-source";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { rejectUnsupportedToolingFeatures } from "@lando/landofile/tooling-unsupported";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, LandofileValidationError, causeMessage } from "@lando/sdk/errors";
import { containsReservedBinding } from "@lando/sdk/expressions";
import { decodeLandofileAuthoringLayer, isPlainRecord } from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import {
  type ConfigTranslateExpectation,
  type ConfigTranslateLayerFragment,
  type ConfigTranslateOutput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileAuthoringShape,
  type LandofileLayer,
  LandofileOverrideWire,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { lookupRecipeSnapshot } from "../../recipes/builtin/snapshots.ts";
import { type UnreadableLayer, layerOrder } from "./app-config-translate-document-set.ts";

const isOverrideWire = Schema.is(LandofileOverrideWire(Schema.Unknown));

/** The first problem, with the setting it is about. */
const describeFailure = (cause: unknown): string => {
  const [issue] = cause instanceof LandofileValidationError ? (cause.issues ?? []) : [];
  if (issue !== undefined) return `${formatValidationIssuePath(issue.path)}: ${issue.message}`;
  return typeof cause === "string" ? cause : causeMessage(cause);
};

/** A file this layer always includes from the app that is not there. */
const missingInclude = Effect.fnUntraced(function* (
  appRoot: string,
  { includes }: ConfigTranslateLayerFragment["fragment"],
) {
  const authored = isOverrideWire(includes) ? includes.value : includes;
  const entries = Array.isArray(authored) ? authored : [];
  for (const entry of entries) {
    const { source, when, optional } =
      typeof entry === "string" ? { source: entry, when: undefined, optional: undefined } : entry;
    if (when !== undefined || optional === true || typeof source !== "string" || source.includes("{{"))
      continue;
    if (classify(source) !== "local") continue;
    if (!(yield* Effect.promise(() => Bun.file(resolve(appRoot, source)).exists()))) return source;
  }
  return undefined;
});

export const encodeTranslateOutputs = Effect.fnUntraced(function* (
  location: { readonly appRoot: string; readonly inputPath: string },
  fragments: {
    readonly outputs: readonly ConfigTranslateOutput[];
    readonly currentLowerV4Fragments: readonly ConfigTranslateLayerFragment[];
    readonly unreadable: readonly UnreadableLayer[];
    readonly expectations?: readonly ConfigTranslateExpectation[];
  },
  encode: NonNullable<ConfigTranslatorShape["encode"]>,
) {
  const outputs = fragments.outputs.toSorted((a, b) => layerOrder(a.targetLayer) - layerOrder(b.targetLayer));
  const layers = landofileLayerPaths(location.appRoot);
  const fileOf = (id: LandofileLayer) => basename(layers.find(({ layer }) => layer === id)?.yamlPath ?? id);
  const isReplaced = (layer: LandofileLayer) => outputs.some(({ targetLayer }) => targetLayer === layer);
  const highest = Math.max(...outputs.map(({ targetLayer }) => layerOrder(targetLayer)));
  const missing = fragments.unreadable.find(({ layer }) => !isReplaced(layer) && layerOrder(layer) < highest);
  if (missing !== undefined)
    return yield* new ConfigTranslateError({
      message: `${missing.file} loads before the translated files, and Lando can't check them against it.`,
      cause: missing.cause,
      remediation: `Make ${missing.file} a valid Lando 4 YAML file of at most 1 MiB, then translate again. Nothing was written.`,
    });
  const kept = fragments.currentLowerV4Fragments.filter(({ layerId }) => !isReplaced(layerId));
  for (const { layerId, fragment } of kept) {
    const source = yield* missingInclude(location.appRoot, fragment);
    if (source !== undefined)
      return yield* new ConfigTranslateError({
        message: `${fileOf(layerId)} includes ${source}, which does not exist, so the app would not load.`,
        remediation: `Add ${source} or remove that include, then translate again. Nothing was written.`,
      });
  }
  const ordered = [
    ...kept.map((f) => ({ layer: f.layerId, fragment: f.fragment })),
    ...outputs.map((o) => ({ layer: o.targetLayer, fragment: o.fragment })),
  ].sort((a, b) => layerOrder(a.layer) - layerOrder(b.layer));
  const native: Record<string, unknown>[] = [];
  const recipeIdsByLayer = new Map<ConfigTranslateOutput["targetLayer"], string | undefined>();
  let merged: Record<string, unknown> = {};
  for (const entry of ordered) {
    if (containsReservedBinding(entry.fragment))
      return yield* new ConfigTranslateError({
        message: `The translation for ${entry.layer} contains a reserved environment binding object.`,
        remediation: "Write an authored expression rather than a runtime environment descriptor.",
      });
    const file = fileOf(entry.layer);
    const invalidPrefix = (cause: unknown) =>
      isReplaced(entry.layer)
        ? new ConfigTranslateError({
            message: `Invalid merge prefix at layer ${entry.layer}.`,
            cause,
            remediation: `Correct the merge prefix on layer ${entry.layer} so it is a plain object, then retry translation.`,
          })
        : new ConfigTranslateError({
            message: `${file} would not load with the translated files: ${describeFailure(cause)}`,
            cause,
            remediation: `Fix ${file}, then translate again. Nothing was written.`,
          });
    const authored = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(entry.fragment, {
      onExcessProperty: "error",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(LandofileAuthoringFragmentNative)(value, { onExcessProperty: "error" }),
      ),
      mapFailures(invalidPrefix),
    );
    const mapping = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(
      authored,
    ).pipe(mapFailures(invalidPrefix));
    const layer = yield* decodeLandofileAuthoringLayer(entry.layer, mapping, merged).pipe(
      mapFailures(invalidPrefix),
    );
    native.push(layer);
    merged = yield* Effect.fromResult(mergeRecipeLayers(native)).pipe(mapFailures(invalidPrefix));
    const recipeId = isPlainRecord(merged.recipe) ? merged.recipe.id : undefined;
    recipeIdsByLayer.set(entry.layer, typeof recipeId === "string" ? recipeId : undefined);
  }
  yield* Schema.decodeUnknownEffect(LandofileAuthoringShape)(merged, { onExcessProperty: "error" }).pipe(
    mapFailures(
      (cause) =>
        new ConfigTranslateError({
          message: "Translation is not a complete Landofile.",
          cause,
          remediation:
            "Ensure translation outputs cover required Landofile fields (name/services), then retry.",
        }),
    ),
  );
  yield* rejectUnsupportedToolingFeatures(location.inputPath, merged);
  const assessmentDiagnostics = yield* assessTranslateExpectations(fragments.expectations, merged);
  return yield* Effect.forEach(outputs, (output) =>
    Effect.gen(function* () {
      const layer = layers.find((item) => item.layer === output.targetLayer);
      if (layer === undefined)
        return yield* Effect.fail(
          new ConfigTranslateError({
            message: `No declared target for ${output.targetLayer}.`,
            remediation: `Choose a known Landofile layer for this app; ${output.targetLayer} is not declared.`,
          }),
        );
      if (yield* Effect.promise(() => Bun.file(layer.typescriptPath).exists()))
        return yield* Effect.fail(
          new ConfigTranslateError({
            message: `${layer.typescriptPath} is a TypeScript Landofile, so this layer is read-only for translation.`,
            remediation: `Remove ${layer.typescriptPath} or convert it manually before writing YAML with --to lando4.`,
          }),
        );
      const recipeId = recipeIdsByLayer.get(output.targetLayer);
      const recipeOptionTypes =
        recipeId === undefined ? undefined : lookupRecipeSnapshot(recipeId)?.optionTypes;
      const result = yield* encode({
        context: merged,
        fragment: output.fragment,
        ...(recipeOptionTypes === undefined ? {} : { recipeOptionTypes }),
      });
      return {
        target: { layer: output.targetLayer, path: layer.yamlPath, content: result.text },
        diagnostics:
          output === outputs[0] ? [...result.diagnostics, ...assessmentDiagnostics] : result.diagnostics,
      };
    }),
  );
});
