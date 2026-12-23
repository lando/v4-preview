import { basename, relative } from "node:path";
import { LANDOFILE_LAYER_POSITIONS, presentLandofileLayers } from "@lando/landofile/layers";
import { parseLandofile } from "@lando/landofile/parser";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, type LandofileFormConflictError } from "@lando/sdk/errors";
import { decodeLandofileAuthoringLayer, isPlainRecord } from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import type {
  ConfigTranslateDocument,
  ConfigTranslateLayerFragment,
  LandofileLayer,
  PortablePath,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";

const longestBasenamesFirst = LANDOFILE_LAYER_POSITIONS.toSorted(
  (left, right) => right.basename.length - left.basename.length,
);

export type TranslateSourceLayer = LandofileLayer | "recipe";

export const sourceLayerForSourcePath = (path: PortablePath | string): TranslateSourceLayer => {
  const filename = basename(path);
  if (filename === ".lando.recipe.yml") return "recipe";
  return (
    longestBasenamesFirst.find(
      (position) => filename === `${position.basename}.yml` || filename === `${position.basename}.yaml`,
    )?.layer ?? "canonical"
  );
};

const SOURCE_LAYER_ORDER = {
  base: 0,
  dist: 1,
  recipe: 2,
  upstream: 3,
  canonical: 4,
  local: 5,
  user: 6,
} as const satisfies Readonly<Record<TranslateSourceLayer, number>>;

export const sourceLayerOrder = (layer: TranslateSourceLayer): number => SOURCE_LAYER_ORDER[layer];

export const targetLayerForSourceLayer = (layer: TranslateSourceLayer): LandofileLayer =>
  layer === "recipe" ? "dist" : layer;

export const layerForSourcePath = (path: PortablePath | string): LandofileLayer =>
  targetLayerForSourceLayer(sourceLayerForSourcePath(path));

const LANDOFILE_LAYER_ORDER: ReadonlyArray<LandofileLayer> = LANDOFILE_LAYER_POSITIONS.toSorted(
  (left, right) => left.order - right.order,
).map(({ layer }) => layer);

export const layerOrder = (layer: LandofileLayer): number => LANDOFILE_LAYER_ORDER.indexOf(layer);

export const orderSourcePaths = (paths: ReadonlyArray<PortablePath>): ReadonlyArray<PortablePath> =>
  paths.toSorted(
    (left, right) =>
      sourceLayerOrder(sourceLayerForSourcePath(left)) - sourceLayerOrder(sourceLayerForSourcePath(right)) ||
      (left < right ? -1 : left > right ? 1 : 0),
  );

export interface DocumentSetShape {
  readonly mode: "full" | "single-layer";
  readonly selectedSourceIds: ReadonlyArray<string>;
  readonly writableLayerIds: ReadonlyArray<LandofileLayer>;
}

export const buildDocumentSetShape = (args: {
  readonly sourceIds: ReadonlyArray<string>;
  readonly selected: ReadonlyArray<string> | undefined;
}): DocumentSetShape => {
  if (args.selected === undefined || args.selected.length === 0) {
    return {
      mode: "full",
      selectedSourceIds: [...args.sourceIds],
      writableLayerIds: LANDOFILE_LAYER_ORDER,
    };
  }
  const selectedLayers = new Set(args.selected.map(layerForSourcePath));
  return {
    mode: "single-layer",
    selectedSourceIds: [...args.selected],
    writableLayerIds: LANDOFILE_LAYER_ORDER.filter((layer) => selectedLayers.has(layer)),
  };
};

interface LowerV4LayerFragmentsOptions {
  readonly appRoot: string;
  readonly selectedSourceIds: ReadonlyArray<string>;
  readonly documents: ReadonlyArray<ConfigTranslateDocument>;
}

/**
 * The Lando 4 files around the selected ones, in layer order. A conversion builds on every file below them,
 * so those must be Lando 4. The files above decide which converted settings still apply, and one of them can
 * name the recipe, so each counts as soon as it is Lando 4.
 */
export const lowerV4LayerFragments: (
  args: LowerV4LayerFragmentsOptions,
) => Effect.Effect<
  ReadonlyArray<ConfigTranslateLayerFragment>,
  ConfigTranslateError | LandofileFormConflictError
> = Effect.fnUntraced(function* (
  args: LowerV4LayerFragmentsOptions,
): Effect.fn.Return<
  ReadonlyArray<ConfigTranslateLayerFragment>,
  ConfigTranslateError | LandofileFormConflictError
> {
  if (args.selectedSourceIds.length === 0) return [];
  const highest = Math.max(...args.selectedSourceIds.map((id) => layerOrder(layerForSourcePath(id))));
  const present = yield* presentLandofileLayers(args.appRoot);
  const unselected = present
    .filter(
      ({ filePath }) =>
        !args.selectedSourceIds.includes(relative(args.appRoot, filePath).replaceAll("\\", "/")),
    )
    .toSorted((left, right) => left.order - right.order);
  const established: Readonly<Record<string, unknown>>[] = [];
  const readFragment = ({ layer, filePath }: (typeof unselected)[number]) => {
    const relativePath = relative(args.appRoot, filePath).replaceAll("\\", "/");
    const invalidFragment = (cause: unknown) =>
      new ConfigTranslateError({
        message: `${relativePath} is not a v4 Landofile fragment, so it cannot supply single-layer validation context.`,
        remediation: `Convert ${relativePath} first with --file ${relativePath}, or run a full conversion without --file.`,
        cause,
      });
    if (filePath.endsWith(".ts")) return Effect.fail(invalidFragment("TypeScript Landofiles are opaque."));
    const document = args.documents.find((item) => String(item.path ?? item.sourceId) === relativePath);
    if (document === undefined)
      return Effect.fail(
        new ConfigTranslateError({
          message: `${relativePath} has no bounded translation snapshot, so it cannot supply single-layer validation context.`,
          remediation: `Convert ${relativePath} first with --file ${relativePath}, or run a full conversion without --file.`,
        }),
      );
    const content = new TextDecoder().decode(document.bytes);
    return parseLandofile({ file: filePath, content, cwd: args.appRoot }).pipe(
      // Lando 3 named its recipe by a plain string. Conversion writes the id and options instead.
      Effect.filterOrFail(
        (value) => !isPlainRecord(value) || typeof value.recipe !== "string",
        () => "It names a Lando 3 recipe.",
      ),
      Effect.flatMap((value) =>
        Effect.fromResult(mergeRecipeLayers(established)).pipe(
          Effect.flatMap((prefix) => decodeLandofileAuthoringLayer(filePath, value, prefix)),
        ),
      ),
      Effect.tap((value) => Effect.sync(() => established.push(value))),
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(value, { onExcessProperty: "error" }),
      ),
      Effect.flatMap((value) =>
        Schema.encodeEffect(LandofileAuthoringFragment)(value, { onExcessProperty: "error" }),
      ),
      mapFailures(invalidFragment),
      Effect.map((fragment): ConfigTranslateLayerFragment => ({ layerId: layer, fragment })),
    );
  };
  const fragments = yield* Effect.forEach(
    unselected.filter(({ order }) => order < highest),
    readFragment,
  );
  for (const file of unselected.filter(({ order }) => order > highest)) {
    const fragment = yield* Effect.option(readFragment(file));
    if (Option.isSome(fragment)) fragments.push(fragment.value);
  }
  return fragments;
});
