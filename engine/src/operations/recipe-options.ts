import { type LandofileReplacement, attributeLintIssue } from "@lando/landofile/lint";
import { type SourceDocument, provenanceOf } from "@lando/landofile/provenance";
import { inspectReplacementRecipe } from "@lando/landofile/service";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { isLandofileOverride, isLandofileReset, isPlainRecord } from "@lando/sdk/landofile";
import {
  type LoadScopedLandofile,
  RecipeProducer,
  type ValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect, Option, Schema } from "effect";
import { getAtPath } from "../config-write/dot-path.ts";
import { parseConfigPath } from "../config-write/selector.ts";
import { type ValueType, parseConfigValue } from "../config-write/write-core.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { RecipeOptionCheck } from "../services/recipe-option-check.ts";

const bundledProducer = (recipe: unknown) => {
  const producer = getAtPath(recipe, ["producer"]);
  return Schema.is(RecipeProducer)(producer) && producer.sourceKind === "bundled" ? producer : undefined;
};

const optionName = (path: ValidationIssuePath) =>
  path.length === 3 && path[0] === "recipe" && path[1] === "options" && typeof path[2] === "string"
    ? path[2]
    : undefined;

export const checkRecipeOptionEdit = Effect.fnUntraced(function* (
  replacement: LandofileReplacement,
  key: string,
  raw: string,
  type: ValueType | undefined,
) {
  const file = replacement.targetFile;
  const path = yield* Effect.fromResult(parseConfigPath(key, file, "set"));
  const name = optionName(path);
  if (name === undefined) return;
  const port = yield* Effect.serviceOption(RecipeOptionCheck);
  if (Option.isNone(port)) return;
  const producer = bundledProducer(
    yield* inspectReplacementRecipe(replacement, yield* scopedLandofileRuntimeInputs),
  );
  if (!producer) return;
  const value = type === undefined ? raw : yield* Effect.fromResult(parseConfigValue(raw, type, file));
  const result = yield* port.value.check(producer, name, value, type === undefined ? "answer" : "authored");
  if (!result || result.accepted) return result?.value;
  return yield* new LandofileWriteValidationError({
    file,
    path: key,
    message: result.message,
    remediation: result.suggestion,
    issues: [validationIssue(path, result.message, result.suggestion)],
  });
});

export const recipeOptionFindings = Effect.fnUntraced(function* (
  recipe: unknown,
  sources: readonly SourceDocument[],
) {
  const producer = bundledProducer(recipe);
  if (!producer) return [];
  const port = yield* Effect.serviceOption(RecipeOptionCheck);
  if (Option.isNone(port)) return [];
  const findings = [];
  for (const source of sources) {
    if (source.include) continue;
    const authored = getAtPath(source.document, ["recipe", "options"]);
    const options = isLandofileOverride(authored) ? authored.value : authored;
    if (!isPlainRecord(options)) continue;
    for (const [name, entry] of Object.entries(options)) {
      if (isLandofileReset(entry)) continue;
      const value = isLandofileOverride(entry) ? entry.value : entry;
      const result = yield* port.value.check(producer, name, value, "authored");
      if (!result || result.accepted) continue;
      const path = ["recipe", "options", name];
      const { file, layer } = source;
      const issue = attributeLintIssue(
        {
          rule: "landofile.recipe-option",
          severity: "warning",
          path,
          message: result.message,
          suggestion: result.suggestion,
          source: { file, layer, path },
        },
        "fragment",
        [source],
      );
      findings.push({ issue, file, name });
    }
  }
  return findings;
});

export const publishRecipeOptionWarnings = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const findings = yield* recipeOptionFindings(
    landofile.document.recipe,
    provenanceOf(landofile)?.documents ?? [],
  );
  yield* publishCommandWarnings(
    findings.map(({ issue, file, name }) => ({
      code: "LANDO_RECIPE_OPTION_UNLISTED" as const,
      message: `${file}${issue.line === undefined ? "" : `:${issue.line}`}: ${issue.message}`,
      ...(issue.suggestion === undefined ? {} : { remediation: issue.suggestion }),
      context: { file, option: name },
    })),
  );
});
