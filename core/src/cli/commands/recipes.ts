import { dirname, isAbsolute, relative, resolve } from "node:path";
import { shellArg } from "@lando/paths/shell-quote";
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
import { Effect, Option, Result, Schema, Tuple } from "effect";
import { getRecipeCatalog } from "../../recipes/catalog";
import { renderRecipeCatalog } from "../../recipes/catalog-render";
import { compileResolvedRecipe } from "../../recipes/compiled-source";
import { type PreparedRecipeInit, prepareRecipeInit } from "../../recipes/prepared-init";
import { resolveRecipeSource } from "../../recipes/resolved-source";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { resolveRecipeRef } from "../../recipes/source";
import { mapSourceAcquisitionError } from "../../recipes/source-session";
import type { RecipeTsConsent } from "../../recipes/ts-consent";
import { variantAnswers } from "../../recipes/variant-answers";
import type { DiagnosticReport } from "../diagnostic-report";
import { type RenderContext, isDecoratedContext, renderUiResult } from "../renderer-boundary";
import { buildConfigLintBlocks, renderConfigLintResult } from "./app-config-lint";
import { lintComponent } from "./config-lint-rendering";
import { defaultAppNameFromCwd } from "./init-app-name";
import { initOptionPrompts } from "./init-option-answers";
import { loadRecipeEncoder } from "./init-preparation";
import { countLabel } from "./panel-counts";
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
const conflictPathsDescription = "Paths relative to the current directory that block initialization.";
const readinessDescription = "Whether initialization can proceed with default answers in this directory.";
const RecipeReadiness = Schema.Union([
  Schema.Struct({
    ...RecipeReadinessFields,
    readiness: Schema.Literal("conflict").annotate({ description: readinessDescription }),
    conflicts: Schema.NonEmptyArray(Schema.String).annotate({ description: conflictPathsDescription }),
  }),
  Schema.Struct({
    ...RecipeReadinessFields,
    readiness: Schema.Literals(["requires-input", "ready"]).annotate({ description: readinessDescription }),
    conflicts: Schema.Tuple([]).annotate({ description: conflictPathsDescription }),
  }),
]);
const DescribeFields = {
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  version: Schema.String,
  source: Schema.String,
  tags: Schema.Array(Schema.String),
  prompts: Schema.Array(RecipesPromptSchema),
  files: Schema.Array(Schema.String),
};
export const RecipesDescribeResultSchema = RecipeReadiness.mapMembers(
  Tuple.map(Schema.fieldsAssign(DescribeFields)),
);
export type RecipesDescribeResult = typeof RecipesDescribeResultSchema.Type;
/** The directory is for the human validate hint, not part of the machine result. */
type RecipesDescribeInspection = RecipesDescribeResult & { readonly localRecipeDirectory?: string };
const Answers = Schema.Record(Schema.String, Schema.Unknown);
const CandidateLint = Schema.Struct({
  status: Schema.Literals(["checked", "partial"]),
  answers: Answers,
  result: ConfigLintResult.annotate({ description: "Config lint." }),
}).annotate({ identifier: "RecipeCandidateLint" });
const DefaultLint = Schema.Union([
  Schema.Struct({ status: Schema.Literal("not-checked") }),
  CandidateLint,
]).annotate({ description: "Default answers." });
const VariantLint = Schema.Union([
  CandidateLint,
  Schema.Struct({ status: Schema.Literal("blocked"), answers: Answers, stage: Schema.String }),
]);
const ValidateFields = {
  valid: Schema.Boolean.annotate({ description: "No variant errors." }),
  id: Schema.String,
  source: Schema.String,
  prompts: Schema.Number,
  files: Schema.Number,
  lint: DefaultLint,
  variants: Schema.Array(VariantLint),
  fixedOptions: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
};
export const RecipesValidateResultSchema = RecipeReadiness.mapMembers(
  Tuple.map(Schema.fieldsAssign(ValidateFields)),
);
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
  const request = {
    compiled,
    appRoot: options.cwd,
    appName: defaultAppNameFromCwd(options.cwd),
    encoder,
  };
  const preparation = yield* prepareRecipeInit({ ...request, answers: {} });
  const prepared = preparation.status === "ready" ? preparation : undefined;
  const [conflict, ...otherConflicts] = prepared?.conflicts ?? [];
  const readiness: typeof RecipeReadiness.Type = {
    initializable: true,
    historyEligible: compiled.historyEligible,
    ...(prepared === undefined ? {} : { preview: prepared.preview }),
    ...(conflict === undefined
      ? {
          readiness: prepared === undefined ? "requires-input" : "ready",
          conflicts: [],
          missingAnswers: preparation.status === "requires-input" ? preparation.missing : [],
        }
      : { readiness: "conflict", conflicts: [conflict, ...otherConflicts], missingAnswers: [] }),
  };
  return { manifest: compiled.manifest, source: resolved.source, readiness, request, resolution, prepared };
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
  const { manifest, source, readiness, resolution } = yield* inspectRecipe(ref, options, false);
  const origin = resolution.sources.at(-1)?.origin;
  const directory =
    origin?.kind === "directory" && origin.acquisitionRoot === undefined
      ? relative(options.cwd, origin.root)
      : undefined;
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
    ...(directory === undefined
      ? {}
      : { localRecipeDirectory: isAbsolute(directory) ? directory : `./${directory}` }),
  } satisfies RecipesDescribeInspection;
});
export const recipesValidate = Effect.fn("Recipes.validate")(function* (
  path: string,
  options: InspectRecipeOptions,
) {
  const { manifest, source, readiness, request, resolution, prepared } = yield* inspectRecipe(
    path,
    options,
    true,
  );
  const { answers, fixedOptions, truncated } = variantAnswers(
    request.compiled.snapshot,
    readiness.missingAnswers,
    resolution.configLayers.flatMap(({ value }) => (value.when === undefined ? [] : [value.when])),
  );
  let lint: RecipesValidateResult["lint"] = { status: "not-checked" };
  const variants: (typeof VariantLint.Type)[] = [];
  if (prepared || answers.length > 0) {
    const { hostPlugins, lintRecipeCandidate } = yield* Effect.promise(
      () => import("../../recipes/candidate-lint"),
    );
    const plugins = yield* hostPlugins;
    const check = Effect.fnUntraced(function* (candidate: PreparedRecipeInit) {
      const result = yield* lintRecipeCandidate({
        prepared: candidate,
        compiled: request.compiled,
        resolution,
        plugins,
      });
      return {
        status: result.skipped?.length ? "partial" : "checked",
        answers: candidate.answers,
        result,
      } as const;
    });
    if (prepared) lint = yield* check(prepared);
    for (const values of answers) {
      const outcome = yield* Effect.result(prepareRecipeInit({ ...request, answers: values }));
      if (Result.isFailure(outcome)) {
        variants.push({ status: "blocked", answers: values, stage: outcome.failure.stage });
      } else if (outcome.success.status === "ready") {
        variants.push(yield* check(outcome.success));
      } else {
        variants.push({ status: "blocked", answers: values, stage: "requires-input" });
      }
    }
  }
  return {
    valid:
      (lint.status === "not-checked" || lint.result.valid) &&
      variants.every((v) => v.status !== "blocked" && v.result.valid),
    variants,
    fixedOptions,
    truncated,
    id: manifest.id,
    source,
    prompts: initOptionPrompts(manifest).length,
    files: manifest.files?.length ?? 0,
    ...readiness,
    lint,
  } satisfies RecipesValidateResult;
});
const readinessText = (result: typeof RecipeReadiness.Type, displayPath = (path: string) => path): string => {
  switch (result.readiness) {
    case "conflict": {
      const landofiles = result.conflicts.length === 1 ? "Landofile" : "Landofiles";
      return `conflict: this directory already has ${result.conflicts.map(displayPath).join(", ")}. Remove the existing ${landofiles} or choose a different directory.`;
    }
    case "requires-input":
    case "ready":
      return result.readiness;
    default:
      return result satisfies never;
  }
};

export const renderRecipesDescribeResult = (
  result: RecipesDescribeInspection,
  ctx?: RenderContext,
): string => {
  const readiness = readinessText(result);
  const validateCommand =
    result.localRecipeDirectory === undefined
      ? undefined
      : `lando meta recipes validate ${shellArg(result.localRecipeDirectory)}`;
  const kv: UiKvItem[] = [
    { label: "Source", value: result.source },
    {
      label: "Readiness",
      value: readiness,
      tone: result.readiness === "ready" ? "ok" : "warn",
    },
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
  const counts = [
    ...(result.prompts.length === 0 ? [] : [countLabel(result.prompts.length, "option")]),
    ...(result.files.length === 0 ? [] : [countLabel(result.files.length, "file")]),
  ];
  return renderUiResult(
    uiDocument({
      title: `${result.id} ${result.version}`,
      tone: "info",
      subtitle: result.title,
      blocks: [uiText(result.description), uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
      ...(validateCommand === undefined ? {} : { nextSteps: [validateCommand] }),
      ...(counts.length === 0 ? {} : { footer: counts.join(" · ") }),
    }),
    ctx,
    () =>
      [
        `${result.id} ${result.version} - ${result.title}`,
        result.description,
        `source: ${result.source}`,
        `readiness: ${readiness}`,
        ...(result.missingAnswers.length === 0
          ? []
          : [`missing answers: ${result.missingAnswers.join(", ")}`]),
        ...(result.tags.length === 0 ? [] : [`tags: ${result.tags.join(", ")}`]),
        ...result.prompts.map((prompt) => `  ${prompt.name} (${prompt.type}) - ${prompt.message}`),
        ...(result.files.length === 0 ? [] : [`files: ${result.files.join(", ")}`]),
        ...(validateCommand === undefined ? [] : [`validate: ${validateCommand}`]),
      ].join("\n"),
  );
};
export const renderRecipesValidateResult = (
  result: RecipesValidateResult,
  ctx?: RenderContext,
): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) => {
    const notes: string[] = [];
    const reports: { label: string; result: ConfigLintResult }[] = [];
    const candidates =
      result.lint.status === "not-checked" ? result.variants : [result.lint, ...result.variants];
    const checked = candidates.filter(({ status }) => status === "checked").length;
    const partial = candidates.filter(({ status }) => status === "partial").length;
    const blocked = candidates.filter(({ status }) => status === "blocked").length;
    const target =
      result.lint.status === "not-checked" ? "" : ` for ${lintComponent(redact)(result.lint.result.file)}`;
    const coverage = `Config lint${target}: ${checked} fully checked, ${partial} with skipped checks, ${blocked} blocked.`;
    const readiness = readinessText(result, redact);
    if (result.lint.status === "not-checked") {
      notes.push(`Default skipped. Missing answers: ${result.missingAnswers.map(redact).join(", ")}.`);
    }
    if (result.fixedOptions.length)
      notes.push(`Options not varied: ${result.fixedOptions.map(redact).join(", ")}.`);
    if (result.truncated) notes.push("Coverage truncated. Some answer combinations were not checked.");
    const findings = candidates.filter(
      (candidate) => candidate.status !== "checked" || candidate.result.violations.length > 0,
    );
    const detailLimit = 5;
    for (const candidate of findings.slice(0, detailLimit)) {
      const label =
        candidate === result.lint
          ? "Default answers"
          : Object.entries(candidate.answers)
              .map(([key, value]) => `${redact(key)}=${redact(JSON.stringify(value))}`)
              .join(", ");
      if (candidate.status === "blocked") notes.push(`${label}: preparation blocked at ${candidate.stage}.`);
      else reports.push({ label: `${label} (${candidate.status})`, result: candidate.result });
    }
    if (findings.length > detailLimit)
      notes.push(
        `${findings.length - detailLimit} more candidates have findings or skipped checks. Use --format=json for details.`,
      );
    if (isDecoratedContext(ctx)) {
      const kv: UiKvItem[] = [
        { label: "Recipe", value: redact(result.id) },
        { label: "Source", value: redact(result.source) },
        {
          label: "Readiness",
          value: readiness,
          tone: result.readiness === "ready" ? "ok" : "warn",
        },
      ];
      const blocks: UiBlock[] = [uiKv(kv), uiText(coverage)];
      const sections: UiSection[] = [];
      for (const note of notes) blocks.push(uiText(note, { tone: "warn" }));
      for (const report of reports) {
        const { rows, skipped } = buildConfigLintBlocks(report.result, redact);
        sections.push(
          uiSection(report.label, [uiRows(rows, { empty: "No config lint findings." })], {
            tone: report.result.valid ? "ok" : "error",
          }),
        );
        if (skipped.length > 0) sections.push(uiSection("Not checked", [uiRows(skipped)], { tone: "warn" }));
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
    const summary = `${redact(result.source)} ${result.valid ? "is a valid recipe" : "is not a valid recipe"} (id: ${redact(result.id)}; history eligible: ${result.historyEligible}).`;
    return [
      summary,
      `readiness: ${readiness}`,
      coverage,
      ...notes,
      ...reports.flatMap((report) => ["", report.label, renderConfigLintResult(report.result, redact)]),
    ].join("\n");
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
