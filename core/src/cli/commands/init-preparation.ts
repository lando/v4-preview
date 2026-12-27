import { resolve } from "node:path";
import { activeRendererMode } from "@lando/engine/runtime/cli-options";
import { makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import { InteractionRequiredError, RecipeMissingAnswerError } from "@lando/sdk/errors";
import type { PromptBatchOptions, RecipeManifest, RecipePrompt, RecipePromptChoice } from "@lando/sdk/schema";
import {
  type ConfigTranslatorShape,
  InteractionService,
  type InteractionServiceShape,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { makeDefaultResolveInteractionDriver, makeInteractionService } from "../../interaction/service";
import { getInteractionServiceOverride } from "../../interaction/testing-override";
import { acquireInitRecipe } from "../../recipes/acquire";
import { getRecipeCatalog } from "../../recipes/catalog";
import { type PreparedRecipeInit, prepareRecipeInit } from "../../recipes/prepared-init";
import type { PromptAnswers } from "../../recipes/prompts/index";
import { readAnswersFile } from "../prompts/answer-flags";
import { refuseReservedAppName, withAppNameDefault } from "./init-app-name";
import { chromeForInitNamePrompt } from "./init-app-name-chrome";
import { resolveInitDestination } from "./init-destination";
import { initOptionPrompts, typedInitAnswers, validateInitSecretReferences } from "./init-option-answers";
import type { InitAppOptions } from "./init-options";
import { parseInitSourceFlags } from "./init-source";

const APP_NAME_PROMPT = "name";
const RECIPE_SELECT_PROMPT = "__recipe__";

export const loadRecipeEncoder = async (): Promise<ConfigTranslatorShape> => {
  const { BUNDLED_PLUGIN_MODULES } = await import("../../plugins/generated/bundled.ts");
  const module = BUNDLED_PLUGIN_MODULES.find((module) => module.configTranslators?.has("lando4"));
  const loader = module?.configTranslators?.get("lando4");
  if (loader === undefined) throw new Error("Missing bundled lando4 encoder.");
  return loader();
};

const sortedRecipeCatalog = () =>
  [...getRecipeCatalog()].sort((left, right) =>
    left.title.localeCompare(right.title, "en", { sensitivity: "base" }),
  );

const buildRecipeSelectPrompt = (): RecipePrompt => {
  const choices: ReadonlyArray<RecipePromptChoice> = sortedRecipeCatalog().map((entry) => ({
    value: entry.id,
    label: entry.title,
    ...(entry.description.trim() !== "" ? { description: entry.description } : {}),
  }));
  return { name: RECIPE_SELECT_PROMPT, type: "select", message: "Pick a recipe", choices };
};

const resolveRecipeSelection = Effect.fnUntraced(function* (
  options: InitAppOptions,
  interaction: InteractionServiceShape | undefined,
) {
  if (options.recipe !== undefined && options.recipe !== "") return options.recipe;
  if (options.nonInteractive === true || interaction === undefined || options.yes === true) {
    return "empty";
  }
  const collected = yield* Effect.scoped(
    interaction.promptAll([buildRecipeSelectPrompt()], {
      cwd: options.cwd,
      mode: "interactive",
    }),
  ).pipe(
    Effect.catchIf(
      (cause): cause is InteractionRequiredError =>
        cause instanceof InteractionRequiredError && cause.promptName === RECIPE_SELECT_PROMPT,
      () =>
        Effect.fail(
          new InteractionRequiredError({
            message: "No recipe was chosen before input ended.",
            promptName: "recipe",
            remediation:
              "Choose a recipe with --recipe <id>. Supply recipe answers via --answer or --answers, or use --yes to accept defaults.",
          }),
        ),
    ),
  );
  const picked = collected[RECIPE_SELECT_PROMPT];
  return typeof picked === "string" ? picked : (sortedRecipeCatalog()[0]?.id ?? "empty");
});

export const stripSecretInitAnswers = (
  prompts: ReadonlyArray<RecipePrompt>,
  answers: PromptAnswers,
): PromptAnswers => {
  const secretNames = new Set(
    prompts.filter((prompt) => prompt.type === "secret").map((prompt) => prompt.name),
  );
  return Object.fromEntries(Object.entries(answers).filter(([name]) => !secretNames.has(name)));
};

const composeAnswers = Effect.fnUntraced(function* (
  options: InitAppOptions,
  prompts: readonly RecipePrompt[],
) {
  const fileAnswers =
    options.answersFile === undefined
      ? {}
      : yield* Effect.tryPromise({
          try: () => readAnswersFile(resolve(options.cwd, options.answersFile!)),
          catch: (cause) => cause,
        });
  yield* Effect.try({
    try: () => {
      validateInitSecretReferences(prompts, fileAnswers);
      validateInitSecretReferences(prompts, options.answers ?? {});
    },
    catch: (cause) => cause,
  });
  const out: Record<string, string> = { ...fileAnswers, ...(options.answers ?? {}) };
  if (options.name !== undefined && options.name.trim() !== "") {
    out[APP_NAME_PROMPT] = options.name.trim();
  }
  return out;
});

const resolveInitInteraction = Effect.fnUntraced(function* () {
  const ambient = yield* Effect.serviceOption(InteractionService);
  if (Option.isSome(ambient)) return ambient.value;
  return (
    getInteractionServiceOverride() ??
    makeInteractionService({
      resolveDriver:
        activeRendererMode() === "lando" ? makeDefaultResolveInteractionDriver() : async () => undefined,
    })
  );
});

type InternalPromptBatchOptions = PromptBatchOptions & {
  readonly chrome?: ReturnType<typeof chromeForInitNamePrompt>;
  readonly header?: string;
  readonly initialResolved?: PromptAnswers;
};

export interface PreparedInitApp {
  readonly prepared: PreparedRecipeInit;
  readonly directory: string;
  readonly publicAnswers: PromptAnswers;
  readonly appName: string;
  readonly manifest: RecipeManifest;
  readonly reviewEligible: boolean;
}

export const prepareInitApp = Effect.fn("InitApp.prepare")(function* (
  options: InitAppOptions & { readonly userDataRoot?: string },
): Effect.fn.Return<PreparedInitApp, unknown> {
  const { cwd } = options;
  const interaction = yield* resolveInitInteraction();
  const interactiveInteraction = options.nonInteractive === true ? undefined : interaction;
  const sourceOptions = yield* Effect.try({
    try: () => parseInitSourceFlags(options),
    catch: (cause) => cause,
  });
  const recipeRef =
    sourceOptions.url ??
    sourceOptions.package ??
    sourceOptions.id ??
    (yield* resolveRecipeSelection(options, interactiveInteraction));
  const { resolution, questionnaire: manifest } = yield* acquireInitRecipe(
    options,
    sourceOptions,
    recipeRef,
    interactiveInteraction,
  );
  const directory = resolveInitDestination({
    cwd,
    ...(options.destination === undefined ? {} : { destination: options.destination }),
    ...(options.name === undefined ? {} : { name: options.name }),
  });

  const prompts = withAppNameDefault(
    [
      {
        name: "name",
        type: "text",
        message: "App name",
        validate: { pattern: "^[a-z][a-z0-9-]*$", message: "App name must be lowercase kebab-case." },
      },
      ...initOptionPrompts(manifest),
    ],
    options.destination ?? cwd,
  );
  const presetAnswers = yield* composeAnswers(options, prompts);
  yield* refuseReservedAppName(presetAnswers[APP_NAME_PROMPT], directory, options.userDataRoot);
  const typedPreset = yield* Effect.try({
    try: () =>
      typedInitAnswers(
        manifest.snapshot.optionTypes,
        stripSecretInitAnswers(prompts, presetAnswers),
        prompts,
      ),
    catch: (cause) => cause,
  });
  const promptNames = new Set(prompts.map(({ name }) => name));
  const initialResolved: Record<string, PromptAnswers[string]> = {};
  for (const name of Object.keys(manifest.snapshot.optionTypes)) {
    if (promptNames.has(name)) continue;
    if (Object.hasOwn(typedPreset, name) && typedPreset[name] !== undefined) {
      initialResolved[name] = typedPreset[name];
    } else if (Object.hasOwn(manifest.snapshot.defaults, name)) {
      const value = manifest.snapshot.defaults[name];
      if (value !== undefined) initialResolved[name] = value;
    }
  }
  const reviewEligible =
    options.yes !== true &&
    options.nonInteractive !== true &&
    ((sourceOptions.source === undefined && (options.recipe === undefined || options.recipe === "")) ||
      prompts.some(({ name }) => !Object.hasOwn(presetAnswers, name)));
  const promptOptions = {
    answers: presetAnswers,
    cwd,
    ...(options.yes === undefined ? {} : { yes: options.yes }),
    interactive: options.nonInteractive !== true,
    chrome: chromeForInitNamePrompt({ appRoot: options.destination ?? cwd }),
    header: manifest.title,
    ...(Object.keys(initialResolved).length === 0 ? {} : { initialResolved }),
  } satisfies InternalPromptBatchOptions;
  const prompted = yield* Effect.scoped(interaction.promptAll(prompts, promptOptions));
  const collected = { ...presetAnswers, ...prompted };
  yield* refuseReservedAppName(collected[APP_NAME_PROMPT], directory, options.userDataRoot);
  yield* Effect.try({
    try: () => validateInitSecretReferences(prompts, collected),
    catch: (cause) => cause,
  });
  const { compileResolvedRecipe } = yield* Effect.promise(() => import("../../recipes/compiled-source"));
  const compiled = yield* compileResolvedRecipe(resolution);
  const encoder = yield* Effect.promise(() => loadRecipeEncoder());

  // Prompt collection validates declared prompts. Preserve additional explicit
  // options for decomposers, which own their recipe-specific option contract.
  const publicAnswers = yield* Effect.try({
    try: () =>
      typedInitAnswers(compiled.snapshot.optionTypes, stripSecretInitAnswers(prompts, collected), prompts),
    catch: (cause) => cause,
  });
  const appName = collected[APP_NAME_PROMPT];
  if (typeof appName !== "string" || appName === "") {
    return yield* Effect.fail(
      new RecipeMissingAnswerError({
        promptName: APP_NAME_PROMPT,
        message: `Recipe "${recipeRef}" requires a text answer for prompt 'name'.`,
        remediation: "Pass --name <app-name> or answer the 'name' prompt.",
      }),
    );
  }
  const secretAnswers = Object.fromEntries(
    prompts
      .filter(({ type }) => type === "secret")
      .flatMap(({ name }) => {
        const value = collected[name];
        return typeof value === "string" ? [[name, value]] : [];
      }),
  );
  if (options.userDataRoot !== undefined && options.privateFileAccess !== undefined) {
    const userDataRoot = options.userDataRoot;
    const boundary = makeSnapshotBoundary({
      journalRoot: () => userDataRoot,
      privateFileAccess: options.privateFileAccess,
    });
    yield* boundary.ensureConsistent(directory);
  }
  const prepared = yield* prepareRecipeInit({
    compiled,
    appRoot: directory,
    appName,
    answers: publicAnswers,
    secretAnswers,
    encoder,
  });
  if (prepared.status === "requires-input") {
    return yield* Effect.fail(
      new RecipeMissingAnswerError({
        promptName: prepared.missing[0] ?? "",
        message: "Recipe initialization requires additional answers.",
        remediation: "Supply the missing declared options using --answer name=value.",
      }),
    );
  }
  return {
    prepared,
    directory,
    publicAnswers: { ...publicAnswers, ...prepared.answers },
    appName,
    manifest: compiled.manifest,
    reviewEligible,
  };
});
