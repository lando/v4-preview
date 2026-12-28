/**
 * Which files one conversion replaces, or why it must not start.
 *
 * Lando 4 files are never input. The ones below are what the converted files build on, and the ones above
 * win when the app loads, as written. That only works for files with nothing Lando 4 between them, and when
 * no Lando 4 file above them names the recipe their settings belong to.
 */
import type { ConfigTranslateError } from "@lando/sdk/errors";
import { landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateDocumentSetInput } from "@lando/sdk/schema";
import { Effect } from "effect";
import { lando3SourceLayerOrder } from "./contract.ts";
import { type AppFile, convertibleFiles } from "./file-dialects.ts";
import { translateError } from "./translator-source.ts";

export interface ConversionScope {
  readonly convert: readonly AppFile[];
  /** What the owner should know about files that stay as they are. */
  readonly notes: readonly ConfigTranslateDiagnostic[];
}

const convertCommand = (files: readonly AppFile[] = []): string =>
  ["lando app:config:translate --from lando3", ...files.map(({ name }) => `--file ${name}`), "--write"].join(
    " ",
  );
const PLAIN = convertCommand();

const list = (files: readonly AppFile[]): string => files.map(({ name }) => name).join(" and ");
const rank = ({ target }: Pick<AppFile, "target">): number => landofileLayerRank(target);
const order = ({ layer }: AppFile): number => lando3SourceLayerOrder(layer);

const note = (file: AppFile, message: string): ConfigTranslateDiagnostic => ({
  kind: "needs-review",
  sourceId: file.document.sourceId,
  keyPath: [],
  message,
});

const moveByHand = (from: readonly AppFile[], to: AppFile, isRest: boolean): string =>
  `Move the settings from ${list(from)} into ${to.name} by hand in Lando 4 form, then delete ${list(from)}. ${isRest ? `Then run: ${PLAIN}` : "Then check the app with: lando app:config:lint"}`;

/** The refusal when a Lando 4 file separates the files, or takes the recipe away from the lower ones. */
const blockedBy = (
  convert: readonly AppFile[],
  files: readonly AppFile[],
): ConfigTranslateError | undefined => {
  const lowest = Math.min(...convert.map(rank));
  const highest = Math.max(...convert.map(rank));
  const blocking = files.filter(
    (file) =>
      !convert.includes(file) &&
      file.layer !== "recipe" &&
      rank(file) > lowest &&
      (rank(file) < highest || file.recipe?.isLando4 === true),
  );
  const [first] = blocking;
  if (first === undefined) return undefined;
  const lower = convert.filter((file) => rank(file) < rank(first));
  const upper = convert.filter((file) => rank(file) > rank(first));
  const are = lower.length > 1 ? "which are" : "which is";
  const isEither = blocking.every(({ dialect }) => dialect === "both");
  const state = isEither ? "is valid in both Lando 3 and Lando 4" : "is already Lando 4";
  const message =
    first.recipe?.isLando4 === true
      ? `${first.name} ${state} and names the ${first.recipe.name} recipe. It loads after ${list(lower)}, ${are} still Lando 3.`
      : `${first.name} ${state} and loads between ${list(lower)} and ${list(upper)}, which are still Lando 3.`;
  if (isEither)
    return translateError(
      message,
      `Convert them together: ${convertCommand([...convert, ...blocking].toSorted((left, right) => order(left) - order(right)))}`,
    );
  // Without a recipe to share, the lower files can become Lando 4 first and hold the rest up.
  if ([...blocking, ...upper].every(({ recipe }) => recipe === undefined))
    return translateError(
      message,
      `Convert ${list(lower)} first: ${convertCommand(lower)}. Then run: ${PLAIN}`,
    );
  return translateError(message, moveByHand(lower, first, upper.length > 0));
};

/** `.lando.recipe.yml` becomes part of `.lando.dist.yml`, so it has nowhere to go once that is Lando 4. */
const stuckRecipe = (
  convert: readonly AppFile[],
  files: readonly AppFile[],
): ConfigTranslateError | undefined => {
  const recipe = files.find(({ layer, hasSettings }) => layer === "recipe" && hasSettings);
  const dist = files.find(({ layer, dialect }) => layer === "dist" && dialect === "lando4");
  if (recipe === undefined || dist === undefined || convert.every((file) => rank(file) < rank(dist)))
    return undefined;
  const renamed = [
    ...convertibleFiles(files).filter((file) => file !== recipe),
    { ...recipe, target: "upstream" as const },
  ];
  const canRename =
    !files.some(({ layer }) => layer === "upstream") && blockedBy(renamed, files) === undefined;
  return translateError(
    `${recipe.name} converts into ${dist.name}, which is already Lando 4.`,
    canRename
      ? `Rename ${recipe.name} to .lando.upstream.yml, which loads right after it. Then run: ${PLAIN}`
      : moveByHand([recipe], dist, renamed.length > 1),
  );
};

/** The refusal when files outside the selection decide what the selected ones mean. */
const needsUnselected = (
  convert: readonly AppFile[],
  unselected: readonly AppFile[],
  convertible: readonly AppFile[],
): ConfigTranslateError | undefined => {
  const highest = Math.max(...convert.map(order));
  const below = unselected.find(
    (file) =>
      convertible.includes(file) &&
      file.hasSettings &&
      (order(file) < highest || (file.layer === "recipe" && convert.some(({ layer }) => layer === "dist"))),
  );
  // A plain run leaves out a file that both versions can read, so that one has to be named.
  const extra = convert.filter((file) => !convertible.includes(file));
  const all = [...convertible, ...extra].toSorted((left, right) => order(left) - order(right));
  const together = `Convert them together: ${extra.length === 0 ? PLAIN : convertCommand(all)}`;
  if (below !== undefined)
    return translateError(
      `${below.name} ${below.dialect === "both" ? "converts too" : "is still Lando 3"}, and ${list(convert)} can't convert without it.`,
      together,
    );
  const named = convert.findLast(({ recipe }) => recipe !== undefined)?.recipe?.name;
  const above = unselected.find(
    (file) => file.dialect === "lando3" && file.recipe !== undefined && file.recipe.name !== named,
  );
  return above === undefined
    ? undefined
    : translateError(
        `${above.name} is still Lando 3 and names the recipe that ${list(convert)} ${convert.length > 1 ? "belong" : "belongs"} to.`,
        together,
      );
};

/** What a plain run says about a file both versions can read. The command it gives has to work. */
const eitherNote = (
  file: AppFile,
  files: readonly AppFile[],
  convert: readonly AppFile[],
): ConfigTranslateDiagnostic => {
  const converted = files.map(
    (other): AppFile =>
      convert.includes(other)
        ? { ...other, dialect: "lando4", recipe: other.recipe && { ...other.recipe, isLando4: true } }
        : other,
  );
  const canConvert = [files, converted].every((state) => blockedBy([file], state) === undefined);
  // On a preview, the files below have to convert in the same command.
  const needsOthers =
    needsUnselected(
      [file],
      files.filter((other) => other !== file),
      convert,
    ) !== undefined;
  const together = needsOthers
    ? [...convert, file].toSorted((left, right) => order(left) - order(right))
    : [file];
  const command =
    blockedBy(together, files) === undefined
      ? convertCommand(together)
      : `${PLAIN}. Then run: ${convertCommand([file])}`;
  return note(
    file,
    `${file.name} is valid in both Lando 3 and Lando 4, so it was left alone. ${
      canConvert
        ? `To convert it anyway, run: ${command}`
        : "Lando can't convert it below a Lando 4 recipe, so change it by hand if the app needs it."
    }`,
  );
};

export const conversionScope = (
  files: readonly AppFile[],
  { mode, selectedSourceIds }: Pick<ConfigTranslateDocumentSetInput, "mode" | "selectedSourceIds">,
): Effect.Effect<ConversionScope, ConfigTranslateError> => {
  const broken = files.find(({ dialect }) => dialect === "broken-lando4");
  if (broken !== undefined)
    return Effect.fail(
      translateError(
        `${broken.name} is already Lando 4, but it has an error. ${broken.problem}`,
        `${broken.recipe?.isLando4 === false ? "Remove the recipe line" : "Fix it"}, then run: ${PLAIN}`,
      ),
    );
  const other = selectedSourceIds.find((id) => !files.some(({ document }) => document.sourceId === id));
  if (mode === "single-layer" && other !== undefined)
    return Effect.fail(
      translateError(
        `${other} is not a Lando 3 Landofile in the app root.`,
        `Select one with --file, or convert all of them: ${PLAIN}`,
      ),
    );
  const convertible = convertibleFiles(files);
  const isSelected = ({ document }: AppFile) =>
    mode === "full" || selectedSourceIds.includes(document.sourceId);
  // Selecting a file that both versions can read is how its owner says it is Lando 3.
  const convert =
    mode === "full"
      ? convertible
      : files.filter((file) => isSelected(file) && (convertible.includes(file) || file.dialect === "both"));
  const kept = files.filter((file) => !convert.includes(file));
  if (convert.length > 0) {
    const refusal =
      stuckRecipe(convert, files) ??
      (mode === "full" ? undefined : needsUnselected(convert, kept, convertible)) ??
      blockedBy(convert, files);
    if (refusal !== undefined) return Effect.fail(refusal);
  }
  const left = convertible.filter((file) => !convert.includes(file));
  const unchecked = convert.length === 0 ? [] : left.filter(({ dialect }) => dialect === "lando3");
  return Effect.succeed({
    convert,
    notes: kept.flatMap((file) => {
      if (file === unchecked[0])
        return [
          note(
            file,
            `Still Lando 3, so not checked with the converted files: ${unchecked.map(({ name }) => name).join(", ")}. The app loads once every file is converted. To convert what is left, run: ${PLAIN}`,
          ),
        ];
      if (mode === "full")
        return file.dialect === "both" && file.hasSettings ? [eitherNote(file, files, convert)] : [];
      return isSelected(file) && file.dialect === "lando4" && left.length > 0
        ? [
            note(
              file,
              `${file.name} is already Lando 4. Still Lando 3: ${left.map(({ name }) => name).join(", ")}. To convert what is left, run: ${PLAIN}`,
            ),
          ]
        : [];
    }),
  });
};
