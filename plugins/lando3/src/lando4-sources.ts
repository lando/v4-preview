import type { ConfigTranslateError } from "@lando/sdk/errors";
import { decodeLandofileAuthoringLayer, isPlainRecord } from "@lando/sdk/landofile";
import {
  type ConfigTranslateDocument,
  type ConfigTranslateSourceId,
  LANDOFILE_EDITOR_SCHEMA_URL,
  type LandofileLayer,
} from "@lando/sdk/schema";
import { Effect, Option, Result } from "effect";
import {
  type Lando3Source,
  type Lando3SourceLayer,
  lando3SourceLayerOrder,
  lando3TargetLayer,
} from "./contract.ts";
import { sourceLayerForDocument } from "./detect.ts";
import { mergedToPlain } from "./legacy-merge.ts";
import { mapping } from "./lowering-contract.ts";
import { recipeFailure } from "./recipe-generation.ts";
import { translateError } from "./translator-source.ts";

/** Lando 3 named a recipe by a plain string, so a mapping with an id is Lando 4 provenance. */
const lando4RecipeId = ({ value }: Lando3Source): string | undefined => {
  const { id } = mapping(mapping(mergedToPlain(value)).recipe);
  return typeof id === "string" ? id : undefined;
};

/** Whether nothing but Lando 4 writes the file this way. A file valid in both versions is not. */
const isLando4Source = (document: ConfigTranslateDocument, source: Lando3Source): boolean => {
  const { recipe, runtime } = mapping(mergedToPlain(source.value));
  return (
    lando4RecipeId(source) !== undefined ||
    isPlainRecord(mapping(recipe).options) ||
    runtime === 4 ||
    new TextDecoder()
      .decode(document.bytes)
      .startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}`)
  );
};

export const hasSettings = ({ value }: Lando3Source): boolean =>
  value?.kind === "mapping" && value.entries.size > 0;

const fileOf = ({ path, sourceId }: ConfigTranslateDocument): string => path ?? String(sourceId);
const targetOf = (document: ConfigTranslateDocument) => lando3TargetLayer(sourceLayerForDocument(document));

/** Refuse to convert a Lando 4 file again, and name the other files that may still need it. */
export const rejectLando4Files = Effect.fnUntraced(function* (
  input: {
    readonly sources: readonly Lando3Source[];
    readonly documents: readonly ConfigTranslateDocument[];
    /** Layers whose file core already accepted as Lando 4. */
    readonly converted: ReadonlySet<LandofileLayer>;
    /** Whether the conversion uses a file that has nowhere to go. */
    readonly needs: (source: Lando3Source) => boolean;
  },
  parse: (document: ConfigTranslateDocument) => Effect.Effect<Lando3Source, ConfigTranslateError>,
): Effect.fn.Return<void, ConfigTranslateError> {
  const { sources, documents } = input;
  // .lando.recipe.yml never becomes a Lando 4 file itself, whatever its target is.
  const isKnown = (document: ConfigTranslateDocument) =>
    sourceLayerForDocument(document) !== "recipe" && input.converted.has(targetOf(document));
  const [converted, remaining] = yield* Effect.partition(documents, (document) =>
    Effect.result(parse(document)).pipe(
      Effect.flatMap((source) =>
        isKnown(document) || (Result.isSuccess(source) && isLando4Source(document, source.success))
          ? Effect.succeed(document)
          : Effect.fail(document),
      ),
    ),
  );
  // Lando 4 has no .lando.recipe.yml, so its settings would have to go into a file already converted.
  const owner = new Map(converted.map((document) => [targetOf(document), document] as const));
  const stuck = remaining.filter((document) => owner.has(targetOf(document)));
  let isBlocked = false;
  for (const document of stuck) {
    const source = yield* Effect.result(parse(document));
    if (Result.isFailure(source) || input.needs(source.success)) isBlocked = true;
  }
  const recipe = sources.find((source) => lando4RecipeId(source) !== undefined);
  const recipeId = recipe === undefined ? undefined : lando4RecipeId(recipe);
  if (recipe === undefined && !isBlocked) return;

  // The next file to load that is still Lando 3 or does not exist yet.
  const free = (["upstream", "canonical"] as const).find((layer) => !owner.has(layer));
  const instead = free === "upstream" ? ".lando.upstream.yml" : ".lando.yml";
  const files = new Set([
    ...(stuck.length > 0 && free !== undefined ? [instead] : []),
    ...remaining.filter((document) => !stuck.includes(document)).map(fileOf),
  ]);
  // Lando 3 loaded these after .lando.recipe.yml, so their settings won.
  const winners = documents.filter((document) =>
    (free === "canonical" ? ["upstream", free] : ["upstream"]).includes(targetOf(document)),
  );
  const overridden =
    winners.length === 0 ? "" : ` Leave out any that ${winners.map(fileOf).join(" or ")} also sets.`;
  const command = `lando app:config:translate --from lando3 ${[...files].map((file) => `--file ${file}`).join(" ")} --write`;
  const [first] = stuck;
  const remediation =
    first === undefined
      ? files.size === 0
        ? "There is nothing left to convert. Run lando app:config:lint to check the app."
        : `Convert only what is still Lando 3: ${command}`
      : free === undefined
        ? `Every file its settings could move to is already Lando 4. Add them to .lando.dist.yml by hand in Lando 4 form, then delete ${fileOf(first)}.${files.size === 0 ? "" : ` Then run: ${command}`}`
        : `Move the settings from ${fileOf(first)} to ${instead}, which loads after it, and delete ${fileOf(first)}.${overridden} Then run: ${command}`;
  const known = first === undefined ? undefined : owner.get(targetOf(first));
  const message =
    first === undefined || known === undefined
      ? `${recipe?.file} is already a Lando 4 Landofile.`
      : `${fileOf(first)} converts into ${fileOf(known)}, which is already a Lando 4 Landofile.`;
  return yield* recipe === undefined || recipeId === undefined
    ? translateError(message, remediation)
    : recipeFailure(recipe, {
        recipeId,
        reason: "already-lando4",
        keyPath: ["recipe"],
        message,
        remediation,
      });
});

const together = (message: string, files: readonly string[]) =>
  translateError(
    message,
    `Convert them together: lando app:config:translate --from lando3 ${files.map((file) => `--file ${file}`).join(" ")} --write`,
  );

/**
 * Refuse to convert half of .lando.dist.yml. .lando.recipe.yml converts into it, so on its own either one
 * would lose the other's settings or leave its file behind.
 */
export const rejectUnselected = (
  sources: readonly Lando3Source[],
  isSelected: (source: { readonly sourceId: ConfigTranslateSourceId }) => boolean,
): Effect.Effect<void, ConfigTranslateError> => {
  const targets = new Set(sources.filter(isSelected).map(({ layer }) => lando3TargetLayer(layer)));
  const missing = sources.filter(
    (source) =>
      !isSelected(source) &&
      (source.layer === "recipe" || targets.has(lando3TargetLayer(source.layer))) &&
      hasSettings(source),
  );
  const [first] = missing;
  if (first === undefined) return Effect.void;
  return Effect.fail(
    together(
      first.layer === "recipe"
        ? ".lando.recipe.yml still has Lando 3 settings, and they load before the selected files."
        : `.lando.recipe.yml converts into ${first.file}, so they can't convert separately.`,
      sources.filter((source) => isSelected(source) || missing.includes(source)).map(({ file }) => file),
    ),
  );
};

/** The refusal for files that need the recipe a later file names, when that file is still Lando 3. */
export const recipeNamedLater = Effect.fnUntraced(function* (
  selected: readonly Lando3Source[],
  documents: readonly ConfigTranslateDocument[],
  parse: (document: ConfigTranslateDocument) => Effect.Effect<Lando3Source, ConfigTranslateError>,
): Effect.fn.Return<ConfigTranslateError | undefined, never> {
  const rank = (layer: Lando3SourceLayer) => lando3SourceLayerOrder(layer);
  const highest = Math.max(...selected.map(({ layer }) => rank(layer)));
  const later: Lando3Source[] = [];
  for (const document of documents) {
    if (rank(sourceLayerForDocument(document)) <= highest) continue;
    const source = yield* Effect.option(parse(document));
    if (Option.isSome(source) && !isLando4Source(document, source.value)) later.push(source.value);
  }
  const plain = (source: Lando3Source) => mapping(mergedToPlain(source.value));
  const naming = later.find((source) => typeof plain(source).recipe === "string");
  if (naming === undefined) return undefined;
  // A file that is also valid Lando 4 needs no conversion, so it can stay between the others.
  const between = yield* Effect.filter(
    later.filter(({ layer }) => rank(layer) < rank(naming.layer)),
    (source) => Effect.isFailure(decodeLandofileAuthoringLayer(source.file, plain(source), {})),
  );
  return together(
    `${naming.file} names the recipe these settings belong to, and it is still a Lando 3 file.`,
    [...selected, ...between, naming].map(({ file }) => file),
  );
});
