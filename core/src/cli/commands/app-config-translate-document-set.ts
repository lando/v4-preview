import { basename, relative } from "node:path";
import { LANDOFILE_LAYER_POSITIONS, presentLandofileLayers } from "@lando/landofile/layers";
import type { LandofileFormConflictError } from "@lando/sdk/errors";
import { readLandofileFragment } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDocument,
  ConfigTranslateLayerFragment,
  LandofileLayer,
  PortablePath,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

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

/** A root layer file that conversion can't read as Lando 4, so it can't check others against it. */
export interface UnreadableLayer {
  readonly layer: LandofileLayer;
  readonly file: string;
  readonly cause: unknown;
}

/**
 * Every root layer file that is valid Lando 4 by itself, in layer order. A translator builds on the ones it
 * does not replace, and the converted app has to load with them.
 */
export const readLando4Layers: (args: {
  readonly appRoot: string;
  readonly documents: ReadonlyArray<ConfigTranslateDocument>;
}) => Effect.Effect<
  {
    readonly fragments: ReadonlyArray<ConfigTranslateLayerFragment>;
    readonly unreadable: ReadonlyArray<UnreadableLayer>;
  },
  LandofileFormConflictError
> = Effect.fnUntraced(function* ({ appRoot, documents }) {
  const present = yield* presentLandofileLayers(appRoot);
  const fragments: ConfigTranslateLayerFragment[] = [];
  const unreadable: UnreadableLayer[] = [];
  for (const { layer, filePath } of present.toSorted((left, right) => left.order - right.order)) {
    const file = relative(appRoot, filePath).replaceAll("\\", "/");
    const document = documents.find((item) => String(item.path ?? item.sourceId) === file);
    const read: Effect.Effect<ConfigTranslateLayerFragment["fragment"], unknown> =
      document === undefined
        ? Effect.fail("It is a TypeScript Landofile, or larger than 1 MiB.")
        : readLandofileFragment({
            file: filePath,
            content: new TextDecoder().decode(document.bytes),
            cwd: appRoot,
          }).pipe(
            Effect.flatMap((value) =>
              Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(value, {
                onExcessProperty: "error",
              }),
            ),
            Effect.flatMap((value) =>
              Schema.encodeEffect(LandofileAuthoringFragment)(value, { onExcessProperty: "error" }),
            ),
          );
    yield* Effect.match(read, {
      onSuccess: (fragment) => {
        fragments.push({ layerId: layer, fragment });
      },
      onFailure: (cause) => {
        unreadable.push({ layer, file, cause });
      },
    });
  }
  return { fragments, unreadable };
});
