import { type LandofileReplacement, attributeLintIssue } from "@lando/landofile/lint";
import { type SourceDocument, provenanceOf } from "@lando/landofile/provenance";
import { inspectReplacementRecipe } from "@lando/landofile/service";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import {
  isPlainRecord,
  landofileLayerRank,
  mergeValuesWithOrigins,
  valueOriginAt,
  withValueOrigins,
} from "@lando/sdk/landofile";
import {
  LandofileShape,
  type LoadScopedLandofile,
  RecipeProducer,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Option, Result, Schema } from "effect";
import { getAtPath } from "../config-write/dot-path.ts";
import { parseConfigPath } from "../config-write/selector.ts";
import { type ValueType, parseConfigValue } from "../config-write/write-core.ts";
import { collectRecipeSites } from "../landofile/recipe-sites.ts";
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
  {
    key,
    raw,
    type,
    redactValue,
  }: {
    readonly key: string;
    readonly raw: string;
    readonly type: ValueType | undefined;
    readonly redactValue: boolean | undefined;
  },
) {
  const file = replacement.targetFile;
  const path = yield* Effect.fromResult(parseConfigPath(key, file, "set"));
  const name = optionName(path);
  const wholeMap = path.length === 2 && path[0] === "recipe" && path[1] === "options";
  if (name === undefined && !wholeMap) return;
  const port = yield* Effect.serviceOption(RecipeOptionCheck);
  if (Option.isNone(port)) return;
  const producer = bundledProducer(
    yield* inspectReplacementRecipe(replacement, yield* scopedLandofileRuntimeInputs),
  );
  if (!producer) return;
  const implicit = name !== undefined && type === undefined;
  const value = implicit
    ? raw
    : yield* Effect.fromResult(parseConfigValue(raw, type ?? "yaml", file, redactValue));
  const options = name === undefined ? value : { [name]: value };
  if (!isPlainRecord(options)) return;
  const issues = [];
  for (const [option, entry] of Object.entries(options)) {
    const result = yield* port.value.check(
      producer,
      option,
      entry,
      implicit ? "answer" : "authored",
      redactValue,
    );
    if (!result) return;
    if (result.accepted) {
      if (!wholeMap) return result.value;
      continue;
    }
    if (wholeMap && redactValue) {
      issues.push({
        path,
        message: "The bundled recipe rejected an entry in the option mapping.",
        suggestion: "Check that the mapping uses declared option names and valid values, then retry.",
      });
      break;
    }
    issues.push({
      path: ["recipe", "options", option],
      message: result.message,
      suggestion: result.suggestion,
    });
  }
  const first = issues[0];
  if (!first) return value;
  return yield* new LandofileWriteValidationError({
    file,
    path: key,
    message: first.message,
    remediation: first.suggestion,
    issues,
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
  let merged = withValueOrigins<SourceDocument | undefined>({}, () => undefined);
  for (const source of sources.toSorted(
    (a, b) => landofileLayerRank(a.layer) - landofileLayerRank(b.layer),
  )) {
    if (source.include || !isPlainRecord(source.document) || !Object.hasOwn(source.document, "recipe"))
      continue;
    merged = mergeValuesWithOrigins(
      LandofileShape,
      merged,
      withValueOrigins({ recipe: source.document.recipe }, () => source),
    );
  }
  const options = getAtPath(merged.value, ["recipe", "options"]);
  if (!isPlainRecord(options)) return [];
  const findings = [];
  for (const [name, value] of Object.entries(options)) {
    const path = ["recipe", "options", name];
    const source = valueOriginAt(merged.origins, path).source;
    if (source === undefined) continue;
    const result = yield* port.value.check(producer, name, value, "authored");
    if (!result || result.accepted) continue;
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
  return findings;
});

export const warnUnusedRecipeOption = (landofile: LoadScopedLandofile, key: string, file: string) => {
  if (landofile.document.recipe === undefined) return Effect.void;
  const parsed = parseConfigPath(key, file);
  const name = Result.isSuccess(parsed) ? optionName(parsed.success) : undefined;
  const sources = provenanceOf(landofile)?.documents;
  if (name === undefined || !sources?.length) return Effect.void;
  for (const source of sources) {
    if (source.hasSkippedInclude || source.form !== "yaml" || detectTemplateDirective(source.content))
      return Effect.void;
    const { sites, analyzable } = collectRecipeSites(source.document, source.file);
    if (!analyzable || sites.some((site) => site.options.has(name))) return Effect.void;
  }
  return publishCommandWarnings([
    {
      code: "LANDO_RECIPE_OPTION_UNUSED",
      context: { option: name },
      message: `Changing recipe.options.${name} has no effect. The option was only used at init; nothing in this Landofile reads recipe.${name}.`,
      remediation: "Edit the generated configuration directly.",
    },
  ]);
};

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

/** Check authored literals against the producer selected by the combined candidate. */
export const checkBatchRecipeOptions = Effect.fnUntraced(function* (
  replacement: LandofileReplacement,
  decoded: LoadScopedLandofile | undefined,
  authored: Record<string, unknown>,
  paths: readonly ValidationIssuePath[],
) {
  const port = yield* Effect.serviceOption(RecipeOptionCheck);
  if (Option.isNone(port)) return;
  const recipe =
    decoded === undefined
      ? yield* inspectReplacementRecipe(replacement, yield* scopedLandofileRuntimeInputs)
      : decoded.document.recipe;
  const producer = bundledProducer(recipe);
  // An override in a higher layer must not hide a rejected value in the target.
  const options = getAtPath(authored, ["recipe", "options"]);
  if (!producer || !isPlainRecord(options)) return;
  for (const [name, value] of Object.entries(options)) {
    if (
      !paths.some(
        ([root, field, key]) =>
          root === "recipe" &&
          (field === undefined || (field === "options" && (key === undefined || key === name))),
      )
    )
      continue;
    const result = yield* port.value.check(producer, name, value, "authored", true);
    if (result && !result.accepted) return ["recipe", "options", name];
  }
});
