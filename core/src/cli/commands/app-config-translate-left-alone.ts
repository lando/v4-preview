/**
 * Convert a file that a translator leaves alone when the app does not pass lint with it as it is.
 *
 * A file can be valid Lando 4 by itself and still mean something else beside the files it loads with. Only
 * lint sees that, so it decides here: the file stays when the app passes with it, and converts when that is
 * what makes the app pass.
 */
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import type { ConfigTranslateError } from "@lando/sdk/errors";
import {
  type ConfigTranslateDiagnostic,
  type ConfigTranslateDocument,
  type ConfigTranslateLayerFragment,
  type ConfigTranslateResult,
  ConfigTranslateSourceId,
  type LandofileLayer,
} from "@lando/sdk/schema";
import { FileSystem, PluginRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import type { DocumentSetShape, UnreadableLayer } from "./app-config-translate-document-set.ts";

export interface Translation {
  readonly shape: DocumentSetShape;
  readonly result: ConfigTranslateResult;
}

const sourceOf = (document: ConfigTranslateDocument): string => String(document.path ?? document.sourceId);
/** The layer whose file this is. The documents are every YAML and JSON file of the app, so most have none. */
const layerOf = (document: ConfigTranslateDocument): LandofileLayer | undefined =>
  LANDOFILE_LAYER_POSITIONS.find(({ basename }) => sourceOf(document) === `${basename}.yml`)?.layer;

const isBlocked = ({ result }: Translation): boolean =>
  result.diagnostics.some(({ kind }) => kind === "unsupported");

const isConverted = ({ result }: Translation, document: ConfigTranslateDocument): boolean =>
  result.outputs.some(({ targetLayer }) => targetLayer === layerOf(document)) ||
  result.deletions.some(({ sourceId }) => sourceId === document.sourceId);

export const settleLeftAloneFiles = Effect.fnUntraced(function* (
  plain: Translation,
  args: {
    readonly appRoot: string;
    readonly documents: readonly ConfigTranslateDocument[];
    readonly lando4Layers: readonly ConfigTranslateLayerFragment[];
    readonly unreadable: readonly UnreadableLayer[];
    readonly translate: (selected: readonly string[]) => Effect.Effect<Translation, ConfigTranslateError>;
    /** The text of each converted layer, checked against these Lando 4 ones. */
    readonly encode: (
      result: ConfigTranslateResult,
      lando4Layers: readonly ConfigTranslateLayerFragment[],
    ) => Effect.Effect<ReadonlyMap<LandofileLayer, string>, unknown>;
  },
): Effect.fn.Return<Translation, never> {
  const { appRoot, documents, lando4Layers } = args;
  const registry = yield* Effect.serviceOption(PluginRegistry);
  // Lint reads the service types and the project's files.
  if (Option.isNone(registry) || Option.isNone(yield* Effect.serviceOption(FileSystem))) return plain;
  // Linting an app with a TypeScript Landofile runs it, which conversion never does.
  if (isBlocked(plain) || args.unreadable.some(({ file }) => file.endsWith(".ts"))) return plain;
  const converted = documents.filter((document) => isConverted(plain, document));
  const convertible = (files: readonly ConfigTranslateDocument[], file: ConfigTranslateDocument) =>
    args
      .translate([...files, file].map(sourceOf))
      .pipe(
        Effect.option,
        Effect.map(Option.filter((translation) => !isBlocked(translation) && isConverted(translation, file))),
      );
  const left = yield* Effect.filter(
    documents.filter(
      (document) =>
        !converted.includes(document) && lando4Layers.some(({ layerId }) => layerId === layerOf(document)),
    ),
    (document) => convertible(converted, document).pipe(Effect.map(Option.isSome)),
  );

  /** Whether the app passes lint without the files in `omitted`. */
  const passes = ({ result }: Translation, omitted: readonly ConfigTranslateDocument[]) =>
    Effect.gen(function* () {
      const isKept = (layer: LandofileLayer) =>
        !result.outputs.some(({ targetLayer }) => targetLayer === layer) &&
        !omitted.some((document) => layerOf(document) === layer);
      const kept = lando4Layers.filter(({ layerId }) => isKept(layerId));
      const decoder = new TextDecoder();
      const layers = new Map([
        ...kept.flatMap(({ layerId }) => {
          const document = documents.find((item) => layerOf(item) === layerId);
          return document === undefined ? [] : [[layerId, decoder.decode(document.bytes)] as const];
        }),
        ...(result.outputs.length === 0 ? [] : yield* args.encode(result, kept)),
      ]);
      return (yield* appConfigLint({ cwd: appRoot, layers })).valid;
    }).pipe(
      Effect.provideService(PluginRegistry, registry.value),
      Effect.orElseSucceed(() => false),
    );

  let current = plain;
  const selected = [...converted];
  for (const [index, file] of left.entries()) {
    const above = left.slice(index + 1);
    if (yield* passes(current, above)) continue;
    const next = yield* convertible(selected, file);
    if (Option.isSome(next) && (yield* passes(next.value, above))) {
      current = next.value;
      selected.push(file);
      continue;
    }
    const failing: ConfigTranslateDiagnostic = {
      kind: "needs-review",
      sourceId: ConfigTranslateSourceId.make(String(file.sourceId)),
      keyPath: [],
      message: `The app doesn't pass lint, and converting ${sourceOf(file)} doesn't change that. To see what is wrong, run: lando app:config:lint`,
    };
    current = {
      ...current,
      result: { ...current.result, diagnostics: [...current.result.diagnostics, failing] },
    };
    break;
  }
  if (selected.length === converted.length) return current;
  // The notes of a plain run about the files that still stay.
  const stays = plain.result.diagnostics.filter(({ keyPath, sourceId }) =>
    left.some((file) => !selected.includes(file) && file.sourceId === sourceId && keyPath.length === 0),
  );
  return {
    ...current,
    result: { ...current.result, diagnostics: [...stays, ...current.result.diagnostics] },
  };
});
