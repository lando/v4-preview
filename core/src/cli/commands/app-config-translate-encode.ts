import { assessTranslateExpectations } from "@lando/engine/planner/home-expectations";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { rejectUnsupportedToolingFeatures } from "@lando/landofile/tooling-unsupported";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import { containsReservedBinding } from "@lando/sdk/expressions";
import { decodeLandofileAuthoringLayer, mergeLandofiles } from "@lando/sdk/landofile";
import {
  type ConfigTranslateExpectation,
  type ConfigTranslateLayerFragment,
  type ConfigTranslateOutput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileAuthoringShape,
} from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { layerOrder } from "./app-config-translate-document-set.ts";

export const encodeTranslateOutputs = Effect.fnUntraced(function* (
  location: { readonly appRoot: string; readonly inputPath: string },
  fragments: {
    readonly outputs: readonly ConfigTranslateOutput[];
    readonly currentLowerV4Fragments: readonly ConfigTranslateLayerFragment[];
    readonly expectations?: readonly ConfigTranslateExpectation[];
  },
  encode: NonNullable<ConfigTranslatorShape["encode"]>,
) {
  const outputs = fragments.outputs.toSorted((a, b) => layerOrder(a.targetLayer) - layerOrder(b.targetLayer));
  const ordered = [
    ...fragments.currentLowerV4Fragments.map((f) => ({ layer: f.layerId, fragment: f.fragment })),
    ...outputs.map((o) => ({ layer: o.targetLayer, fragment: o.fragment })),
  ].sort((a, b) => layerOrder(a.layer) - layerOrder(b.layer));
  let merged: Record<string, unknown> = {};
  for (const entry of ordered) {
    if (containsReservedBinding(entry.fragment))
      return yield* new ConfigTranslateError({
        message: `The translation for ${entry.layer} contains a reserved environment binding object.`,
        remediation: "Write an authored expression rather than a runtime environment descriptor.",
      });
    const invalidPrefix = (cause: unknown) =>
      new ConfigTranslateError({
        message: `Invalid merge prefix at layer ${entry.layer}.`,
        cause,
        remediation: `Correct the merge prefix on layer ${entry.layer} so it is a plain object, then retry translation.`,
      });
    const native = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(entry.fragment, {
      onExcessProperty: "error",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(LandofileAuthoringFragmentNative)(value, { onExcessProperty: "error" }),
      ),
      mapFailures(invalidPrefix),
    );
    const mapping = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(
      native,
    ).pipe(mapFailures(invalidPrefix));
    const layer = yield* decodeLandofileAuthoringLayer(entry.layer, mapping, merged).pipe(
      mapFailures(invalidPrefix),
    );
    merged = mergeLandofiles([merged, layer]);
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
  const layers = landofileLayerPaths(location.appRoot);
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
      const result = yield* encode({
        context: merged,
        fragment: output.fragment,
        ...(output.layout === undefined ? {} : { layout: output.layout }),
      });
      return {
        target: { layer: output.targetLayer, path: layer.yamlPath, content: result.text },
        diagnostics:
          output === outputs[0] ? [...result.diagnostics, ...assessmentDiagnostics] : result.diagnostics,
      };
    }),
  );
});
