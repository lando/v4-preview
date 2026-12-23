import type { ConfigTranslateError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ConfigTranslateDocument, LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { type Lando3Source, lando3TargetLayer } from "./contract.ts";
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

const fileOf = ({ path, sourceId }: ConfigTranslateDocument): string => path ?? String(sourceId);
const targetOf = (document: ConfigTranslateDocument) => lando3TargetLayer(sourceLayerForDocument(document));

/** Refuse to convert a Lando 4 file again, and name the other files that may still need it. */
export const rejectLando4Files = Effect.fnUntraced(function* (
  sources: readonly Lando3Source[],
  documents: readonly ConfigTranslateDocument[],
  parse: (document: ConfigTranslateDocument) => Effect.Effect<Lando3Source, ConfigTranslateError>,
): Effect.fn.Return<void, ConfigTranslateError> {
  const [converted, remaining] = yield* Effect.partition(documents, (document) =>
    Effect.result(parse(document)).pipe(
      Effect.flatMap((source) =>
        Result.isSuccess(source) && isLando4Source(document, source.success)
          ? Effect.succeed(document)
          : Effect.fail(document),
      ),
    ),
  );
  // Lando 4 has no .lando.recipe.yml, so its settings would have to go into a file already converted.
  const owner = new Map(converted.map((document) => [targetOf(document), document] as const));
  const stuck = remaining.filter((document) => owner.has(targetOf(document)));
  const recipe = sources.find((source) => lando4RecipeId(source) !== undefined);
  const recipeId = recipe === undefined ? undefined : lando4RecipeId(recipe);
  const [blocked] = stuck.filter(({ sourceId }) => sources.some((source) => source.sourceId === sourceId));
  if (recipe === undefined && blocked === undefined) return;

  // The next file to load that is still Lando 3 or does not exist yet.
  const free = (["upstream", "canonical"] as const).find((layer) => !owner.has(layer));
  const instead = free === "upstream" ? ".lando.upstream.yml" : ".lando.yml";
  const files = new Set([
    ...(stuck.length > 0 && free !== undefined ? [instead] : []),
    ...remaining.filter((document) => !stuck.includes(document)).map(fileOf),
  ]);
  const command = `lando app:config:translate --from lando3 ${[...files].map((file) => `--file ${file}`).join(" ")} --write`;
  const [first] = stuck;
  const remediation =
    first === undefined
      ? files.size === 0
        ? "There is nothing left to convert. Run lando app:config:lint to check the app."
        : `Convert only what is still Lando 3: ${command}`
      : free === undefined
        ? `Every file its settings could move to is already Lando 4. Add them to .lando.dist.yml by hand in Lando 4 form, then delete ${fileOf(first)}.${files.size === 0 ? "" : ` For the other files, run: ${command}`}`
        : `Move the settings from ${fileOf(first)} to ${instead}, which loads after it, and delete ${fileOf(first)}. Then run: ${command}`;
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
