import { dirname, isAbsolute, resolve } from "node:path";
import { isHomeRelativeSource } from "@lando/scaffold/local-source-locator";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigLintResult, type PromptChoice, type RecipeManifest } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import {
  type UiBlock,
  type UiKvItem,
  type UiSection,
  uiDocument,
  uiKv,
  uiList,
  uiRows,
  uiSection,
  uiTable,
  uiText,
} from "@lando/sdk/ui";
import type { SourceSession } from "@lando/source-acquisition";
import { Effect, Option, Schema } from "effect";
import { getRecipeCatalog } from "../../recipes/catalog";
import { renderRecipeCatalog } from "../../recipes/catalog-render";
import { compileResolvedRecipe } from "../../recipes/compiled-source";
import { prepareRecipeInit } from "../../recipes/prepared-init";
import { resolveRecipeSource } from "../../recipes/resolved-source";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { resolveRecipeRef } from "../../recipes/source";
import { mapSourceAcquisitionError } from "../../recipes/source-session";
import type { RecipeTsConsent } from "../../recipes/ts-consent";
import type { DiagnosticReport } from "../diagnostic-report";
import { type RenderContext, isDecoratedContext, renderUiResult } from "../renderer-boundary";
import { buildConfigLintBlocks, renderConfigLintResult } from "./app-config-lint";
import { defaultAppNameFromCwd } from "./init-app-name";
import { initOptionPrompts } from "./init-option-answers";
import { loadRecipeEncoder } from "./init-preparation";
import { RecipeReadinessFields } from "./recipe-init-schemas";

export const RecipesListEntrySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
});
export const RecipesListResultSchema = Schema.Struct({ recipes: Schema.Array(RecipesListEntrySchema) });
export type RecipesListResult = typeof RecipesListResultSchema.Type;
export const recipesList: Effect.Effect<RecipesListResult> = Effect.sync(() => ({
  recipes: getRecipeCatalog().map(({ id, title, description }) => ({ id, title, description })),
}));
export const renderRecipesListResult = (result: RecipesListResult, ctx?: RenderContext): string =>
  renderUiResult(
    uiDocument({
      title: "Recipes",
      tone: "info",
      blocks: [
        uiTable(
          ["Recipe", "Title", "Description"],
          result.recipes.map((recipe) => [recipe.id, recipe.title, recipe.description]),
          { empty: "No recipes available." },
        ),
      ],
      footer: `${result.recipes.length} ${result.recipes.length === 1 ? "recipe" : "recipes"}`,
    }),
    ctx,
    () => renderRecipeCatalog(result.recipes),
  );
export const RecipesPromptSchema = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  message: Schema.String,
  default: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const RecipesDescribeResultSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  version: Schema.String,
  source: Schema.String,
  tags: Schema.Array(Schema.String),
  prompts: Schema.Array(RecipesPromptSchema),
  files: Schema.Array(Schema.String),
  ...RecipeReadinessFields,
});
export type RecipesDescribeResult = typeof RecipesDescribeResultSchema.Type;
const RecipeCandidateLintSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("not-checked").annotate({
      description: "An option has no default (see missingAnswers); nothing was linted.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literals(["checked", "partial"]).annotate({
      description: "partial: result.skipped lists checks that could not run.",
    }),
    answers: Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "Answers the candidate was prepared with; other variants are not checked.",
    }),
    result: ConfigLintResult,
  }),
]).annotate({ description: "Config lint of the files init would write with the default answers." });
export const RecipesValidateResultSchema = Schema.Struct({
  valid: Schema.Boolean.annotate({ description: "The source compiles and lint found no error." }),
  id: Schema.String,
  source: Schema.String,
  prompts: Schema.Number,
  files: Schema.Number,
  ...RecipeReadinessFields,
  lint: RecipeCandidateLintSchema,
});
export type RecipesValidateResult = typeof RecipesValidateResultSchema.Type;

const inspectionRef = (ref: string, cwd: string, pathOnly: boolean): string => {
  const local =
    pathOnly || isAbsolute(ref) || ref.startsWith(".") || ref.includes("/") || /\.(?:ya?ml|ts)$/.test(ref);
  if (!local || isHomeRelativeSource(ref)) return ref;
  const path = resolve(cwd, ref);
  return /\.(?:ya?ml|ts)$/.test(path) ? dirname(path) : path;
};

export interface InspectRecipeOptions {
  readonly cwd: string;
  readonly registryUrl?: string;
  readonly recipeTsConsent: RecipeTsConsent;
}

const inspectWithSources = Effect.fn("Recipes.inspectWithSources")(function* (
  ref: string,
  options: InspectRecipeOptions & { readonly sources?: SourceSession },
  pathOnly: boolean,
) {
  const resolved = yield* resolveRecipeRef(inspectionRef(ref, options.cwd, pathOnly), options);
  const resolution = yield* resolveRecipeSource(resolved, {
    ...(options.sources === undefined ? {} : { sources: options.sources }),
    ...(options.registryUrl === undefined ? {} : { registryUrl: options.registryUrl }),
    recipeTsConsent: options.recipeTsConsent,
  });
  const compiled = yield* compileResolvedRecipe(resolution);
  const encoder = yield* Effect.promise(loadRecipeEncoder);
  const preparation = yield* prepareRecipeInit({
    compiled,
    appRoot: options.cwd,
    appName: defaultAppNameFromCwd(options.cwd),
    answers: {},
    encoder,
  });
  const prepared = preparation.status === "ready" ? preparation : undefined;
  const readiness =
    preparation.status === "requires-input"
      ? {
          initializable: true as const,
          readiness: "requires-input" as const,
          missingAnswers: preparation.missing,
          historyEligible: compiled.historyEligible,
        }
      : {
          initializable: true as const,
          readiness: preparation.conflicts.length > 0 ? ("conflict" as const) : ("ready" as const),
          missingAnswers: [],
          historyEligible: compiled.historyEligible,
          preview: preparation.preview,
        };
  return { manifest: compiled.manifest, source: resolved.source, readiness, compiled, resolution, prepared };
});

const inspectRecipe = Effect.fn("Recipes.inspect")(function* (
  ref: string,
  options: InspectRecipeOptions,
  pathOnly: boolean,
) {
  const state = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(state)) {
    return yield* inspectWithSources(ref, options, pathOnly);
  }
  const store = (yield* retainedRecipeSourceStore(options.registryUrl)).store;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const sources = yield* store.session.pipe(mapFailures((error) => mapSourceAcquisitionError(error)));
      return yield* inspectWithSources(ref, { ...options, sources }, pathOnly);
    }),
  );
});
const choiceValue = (choice: PromptChoice): string =>
  typeof choice === "object" && choice !== null ? String(choice.value) : String(choice);
const promptsFromManifest = (manifest: RecipeManifest) =>
  initOptionPrompts(manifest).map((prompt) => ({
    name: prompt.name,
    type: prompt.type,
    message: prompt.message,
    ...(prompt.default === undefined ? {} : { default: String(prompt.default) }),
    ...(prompt.choices === undefined ? {} : { choices: prompt.choices.map(choiceValue) }),
  }));
export const recipesDescribe = Effect.fn("Recipes.describe")(function* (
  ref: string,
  options: InspectRecipeOptions,
) {
  const { manifest, source, readiness } = yield* inspectRecipe(ref, options, false);
  return {
    id: manifest.id,
    title: manifest.title,
    description: manifest.description,
    version: manifest.version,
    source,
    tags: [...(manifest.tags ?? [])],
    prompts: promptsFromManifest(manifest),
    files: (manifest.files ?? []).map(({ dest }) => dest),
    ...readiness,
  } satisfies RecipesDescribeResult;
});
export const recipesValidate = Effect.fn("Recipes.validate")(function* (
  path: string,
  options: InspectRecipeOptions,
) {
  const { manifest, source, readiness, compiled, resolution, prepared } = yield* inspectRecipe(
    path,
    options,
    true,
  );
  const lint: RecipesValidateResult["lint"] =
    prepared === undefined
      ? { status: "not-checked" }
      : yield* Effect.promise(() => import("../../recipes/candidate-lint")).pipe(
          // Lazy: only validate pulls in the lint graph; describe and list stay on the cold path.
          Effect.flatMap(({ hostPlugins, lintRecipeCandidate }) =>
            Effect.flatMap(hostPlugins, (plugins) =>
              lintRecipeCandidate({ prepared, compiled, resolution, plugins }),
            ),
          ),
          Effect.map((result) => ({
            status: (result.skipped?.length ?? 0) > 0 ? ("partial" as const) : ("checked" as const),
            answers: prepared.answers,
            result,
          })),
        );
  return {
    valid: lint.status === "not-checked" || lint.result.valid,
    id: manifest.id,
    source,
    prompts: initOptionPrompts(manifest).length,
    files: manifest.files?.length ?? 0,
    ...readiness,
    lint,
  } satisfies RecipesValidateResult;
});
export const renderRecipesDescribeResult = (result: RecipesDescribeResult, ctx?: RenderContext): string => {
  const kv: UiKvItem[] = [
    { label: "Source", value: result.source },
    {
      label: "Readiness",
      value: `${result.readiness} (preparation only; generated Landofile not linted)`,
      tone: result.readiness === "ready" ? "ok" : "warn",
    },
    { label: "History eligible", value: String(result.historyEligible) },
    ...(result.missingAnswers.length === 0
      ? []
      : [{ label: "Missing answers", value: result.missingAnswers.join(", "), tone: "warn" as const }]),
    ...(result.tags.length === 0 ? [] : [{ label: "Tags", value: result.tags.join(", ") }]),
  ];
  const sections: UiSection[] = [];
  if (result.prompts.length > 0) {
    sections.push(
      uiSection("Prompts", [
        uiTable(
          ["Option", "Type", "Prompt"],
          result.prompts.map((prompt) => [prompt.name, prompt.type, prompt.message]),
        ),
      ]),
    );
  }
  if (result.files.length > 0) {
    sections.push(uiSection("Files", [uiList(result.files)]));
  }
  return renderUiResult(
    uiDocument({
      title: `${result.id} ${result.version}`,
      tone: "info",
      subtitle: result.title,
      blocks: [uiText(result.description), uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
    }),
    ctx,
    () =>
      [
        `${result.id} ${result.version} - ${result.title}`,
        result.description,
        `source: ${result.source}`,
        `readiness: ${result.readiness} (preparation only; the generated Landofile is not linted)`,
        `history eligible: ${result.historyEligible}`,
        ...(result.missingAnswers.length === 0
          ? []
          : [`missing answers: ${result.missingAnswers.join(", ")}`]),
        ...(result.tags.length === 0 ? [] : [`tags: ${result.tags.join(", ")}`]),
        ...result.prompts.map((prompt) => `  ${prompt.name} (${prompt.type}) - ${prompt.message}`),
        `files: ${result.files.join(", ")}`,
      ].join("\n"),
  );
};
export const renderRecipesValidateResult = (
  result: RecipesValidateResult,
  ctx?: RenderContext,
): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) => {
    if (isDecoratedContext(ctx)) {
      const kv: UiKvItem[] = [
        { label: "Recipe", value: redact(result.id) },
        { label: "Source", value: redact(result.source) },
        {
          label: "Readiness",
          value: result.readiness,
          tone: result.readiness === "ready" ? "ok" : "warn",
        },
        { label: "History eligible", value: String(result.historyEligible) },
      ];
      const blocks: UiBlock[] = [uiKv(kv)];
      const sections: UiSection[] = [];
      const { lint } = result;
      switch (lint.status) {
        case "not-checked":
          blocks.push(
            uiText(
              `Generated Landofile not linted: no default answer for ${result.missingAnswers.map(redact).join(", ")}.`,
              { tone: "warn" },
            ),
          );
          break;
        case "checked":
        case "partial": {
          const { rows, skipped } = buildConfigLintBlocks(lint.result, redact);
          sections.push(
            uiSection("Config lint", [uiRows(rows, { empty: "No config lint findings." })], {
              tone: lint.result.valid ? "ok" : "error",
            }),
          );
          if (skipped.length > 0) {
            sections.push(uiSection("Not checked", [uiRows(skipped)], { tone: "warn" }));
          }
          break;
        }
        default:
          lint satisfies never;
      }
      const { redact: _skipDoubleRedact, ...paintCtx } = ctx ?? {};
      return renderUiResult(
        uiDocument({
          title: result.valid ? "Valid recipe" : "Invalid recipe",
          tone: result.valid ? "ok" : "error",
          subtitle: redact(result.id),
          blocks,
          ...(sections.length === 0 ? {} : { sections }),
        }),
        ctx === undefined ? undefined : (paintCtx as RenderContext),
      );
    }
    const summary = `${redact(result.source)} ${result.valid ? "is a valid recipe" : "is not a valid recipe"} (id: ${redact(result.id)}; readiness: ${result.readiness}; history eligible: ${result.historyEligible}).`;
    const { lint } = result;
    switch (lint.status) {
      case "not-checked":
        return [
          summary,
          `Generated Landofile not linted: no default answer for ${result.missingAnswers.map(redact).join(", ")}.`,
        ].join("\n");
      case "checked":
      case "partial":
        return [
          summary,
          "",
          "Config lint of the Landofile the default answers generate:",
          renderConfigLintResult(lint.result, redact),
        ].join("\n");
      default:
        return lint satisfies never;
    }
  },
});
const argsFromInput = (input: unknown): Record<string, unknown> => {
  if (
    typeof input !== "object" ||
    input === null ||
    !("args" in input) ||
    typeof input.args !== "object" ||
    input.args === null
  )
    return {};
  return Object.fromEntries(Object.entries(input.args));
};
export const recipeRefFromInput = (input: unknown): string => {
  const ref = argsFromInput(input).ref;
  return typeof ref === "string" ? ref : "";
};
export const recipePathFromInput = (input: unknown): string => {
  const path = argsFromInput(input).path;
  return typeof path === "string" ? path : "";
};
