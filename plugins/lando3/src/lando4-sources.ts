import type { ConfigTranslateError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ConfigTranslateDocument, LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import type { Lando3Source } from "./contract.ts";
import { mergedToPlain } from "./legacy-merge.ts";
import { mapping } from "./lowering-contract.ts";
import { recipeFailure } from "./recipe-generation.ts";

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

/** Refuse to convert a Lando 4 recipe file again, and name the other files that may still need it. */
export const rejectLando4Recipe = Effect.fnUntraced(function* (
  sources: readonly Lando3Source[],
  documents: readonly ConfigTranslateDocument[],
  parse: (document: ConfigTranslateDocument) => Effect.Effect<Lando3Source, ConfigTranslateError>,
): Effect.fn.Return<void, ConfigTranslateError> {
  const converted = sources.find((source) => lando4RecipeId(source) !== undefined);
  const recipeId = converted === undefined ? undefined : lando4RecipeId(converted);
  if (converted === undefined || recipeId === undefined) return;
  const remaining = yield* Effect.filter(documents, (document) =>
    Effect.result(parse(document)).pipe(
      Effect.map((source) => Result.isFailure(source) || !isLando4Source(document, source.success)),
    ),
  );
  const files = remaining.map((document) => `--file ${document.path ?? document.sourceId}`);
  return yield* recipeFailure(converted, {
    recipeId,
    reason: "already-lando4",
    keyPath: ["recipe"],
    message: `${converted.file} is already a Lando 4 Landofile.`,
    remediation:
      files.length === 0
        ? "There is nothing left to convert. Run lando app:config:lint to check the app."
        : `Convert only what is still Lando 3: lando app:config:translate --from lando3 ${files.join(" ")} --write`,
  });
});
