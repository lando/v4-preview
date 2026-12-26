import { join } from "node:path";
import { type TemplateScopes, evaluate, invalidManifest } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplatePolicyError } from "@lando/sdk/errors";
import {
  PromptAnswer,
  type PromptChoiceConstraint,
  type RecipeOptionType,
  type RecipePrompt,
  TemplateQuestion,
  type TemplateSource,
} from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Schema } from "effect";
import { compileResolvedRecipe } from "../../recipes/compiled-source";
import { prepareRecipeInit } from "../../recipes/prepared-init";
import {
  constraintRuleReferencedOptions,
  evaluatePromptConstraints,
} from "../../recipes/prompts/constraints";
import { resolveRecipeSource } from "../../recipes/resolved-source";
import { resolveRecipeRef } from "../../recipes/source";
import { recipeTsConsent } from "../../recipes/ts-consent";
import { checkedOption, initOptionPrompts, typedInitAnswers } from "../commands/init-option-answers";
import { loadRecipeEncoder } from "../commands/init-preparation";

type LandoPart = NonNullable<TemplateSource["lando"]>;

const hostCode = () =>
  new TemplatePolicyError({
    message: "A template cannot evaluate a TypeScript recipe on the host.",
    remediation: "Use a declarative recipe. Use a plugin for work that must run on the host.",
  });

export const resolveTemplateRecipe = Effect.fn("Template.resolveRecipe")(function* (
  recipe: NonNullable<LandoPart["recipe"]>,
  directory: string,
) {
  const consent = recipeTsConsent.refuse("caller-not-authorized");
  const resolved =
    typeof recipe === "string"
      ? yield* resolveRecipeRef(recipe, { cwd: directory, recipeTsConsent: consent }).pipe(
          mapFailures((error) => (error._tag === "RecipeTrustRequiredError" ? hostCode() : error)),
        )
      : {
          id: recipe.id,
          source: join(directory, "recipe.yml"),
          root: directory,
          manifestYaml: emitYamlDocument(recipe),
          authoredSource: recipe,
        };
  const source = yield* resolveRecipeSource(resolved, {
    allowRecipeTs: false,
    recipeTsConsent: consent,
  });
  return yield* compileResolvedRecipe(source);
});

export type ResolvedTemplateRecipe = Effect.Success<ReturnType<typeof resolveTemplateRecipe>>;

export type HiddenRecipeOption =
  | {
      readonly name: string;
      readonly kind: "expression";
      readonly expression: string;
      readonly descriptor: RecipeOptionType;
    }
  | {
      readonly name: string;
      readonly kind: "dropped";
      readonly prompt: RecipePrompt;
    }
  | {
      readonly name: string;
      readonly kind: "unresolved";
    };

export interface ProjectedRecipeQuestions {
  readonly questions: readonly TemplateQuestion[];
  readonly questionByName: ReadonlyMap<string, TemplateQuestion>;
  readonly recipeConstraints: ReadonlyMap<string, readonly PromptChoiceConstraint[]>;
  readonly recipeInitialResolved: Readonly<Record<string, PromptAnswer>>;
  readonly recipeHiddenOptions: readonly HiddenRecipeOption[];
  readonly expressionMappedDependents: ReadonlySet<string>;
}

export interface RecipeQuestionsResult {
  readonly questions: readonly TemplateQuestion[];
  readonly recipeConstraints: ReadonlyMap<string, readonly PromptChoiceConstraint[]>;
  readonly recipeInitialResolved: Readonly<Record<string, PromptAnswer>>;
  readonly recipeHiddenOptions: readonly HiddenRecipeOption[];
  readonly expressionMappedDependents: ReadonlySet<string>;
}

export const projectRecipeQuestions = Effect.fnUntraced(function* (
  compiled: ResolvedTemplateRecipe,
  mappings: LandoPart["options"] | undefined,
  droppedNames?: ReadonlySet<string>,
) {
  const resolvedMappings = mappings ?? {};
  const prompts = initOptionPrompts(compiled.manifest);
  for (const name of Object.keys(resolvedMappings)) {
    if (!Object.hasOwn(compiled.snapshot.optionTypes, name))
      return yield* invalidManifest(`Unknown mapped recipe option ${name}.`);
  }
  const promptByName = new Map(prompts.map((prompt) => [prompt.name, prompt]));
  const mappedNames = new Set(Object.keys(resolvedMappings));
  const dropped = droppedNames ?? new Set<string>();
  const staticResolved: Record<string, PromptAnswer> = {};
  const staticKnownNames = new Set<string>();
  const recipeHiddenOptions: HiddenRecipeOption[] = [];
  const expressionMappedNames = new Set<string>();
  const expressionMappedDependents = new Set<string>();
  const recipeConstraints = new Map<string, readonly PromptChoiceConstraint[]>();
  const added: TemplateQuestion[] = [];
  const questionByName = new Map<string, TemplateQuestion>();

  const splitRules = (constraints: readonly PromptChoiceConstraint[] | undefined) => {
    const staticRules: PromptChoiceConstraint[] = [];
    const dynamicRules: PromptChoiceConstraint[] = [];
    for (const rule of constraints ?? []) {
      const refs = [...constraintRuleReferencedOptions(rule.when)];
      if (refs.every((ref) => staticKnownNames.has(ref))) {
        staticRules.push(rule);
      } else {
        dynamicRules.push(rule);
      }
    }
    return { staticRules, dynamicRules };
  };

  const narrowPrompt = Effect.fnUntraced(function* (
    prompt: RecipePrompt,
    staticRules: readonly PromptChoiceConstraint[],
    dynamicRules: readonly PromptChoiceConstraint[],
  ) {
    let effective = prompt;
    if (staticRules.length > 0) {
      const evaluated = evaluatePromptConstraints({ ...prompt, constraints: staticRules }, staticResolved);
      if (evaluated.kind === "empty" || evaluated.kind === "invalid") {
        return yield* invalidManifest(
          `Mapped recipe options leave no valid choices for recipe option ${prompt.name}.`,
        );
      }
      effective = evaluated.prompt;
    }
    const remaining = new Set(
      (effective.choices ?? []).map((choice) => (typeof choice === "object" ? choice.value : choice)),
    );
    const keptRules: PromptChoiceConstraint[] = [];
    for (const rule of dynamicRules) {
      const kept = rule.exclude.filter((value) => remaining.has(value));
      const [first, ...rest] = kept;
      if (first !== undefined) keptRules.push({ ...rule, exclude: [first, ...rest] });
    }
    return { effective, retained: keptRules };
  });

  const dependsOnExpressionMapped = (rules: readonly PromptChoiceConstraint[]) =>
    rules.some((rule) =>
      [...constraintRuleReferencedOptions(rule.when)].some(
        (ref) => expressionMappedNames.has(ref) || expressionMappedDependents.has(ref),
      ),
    );

  for (const [name, descriptor] of Object.entries(compiled.snapshot.optionTypes)) {
    if (mappedNames.has(name)) {
      const value = resolvedMappings[name];
      if (typeof value === "string" && value.includes("{{")) {
        recipeHiddenOptions.push({ name, kind: "expression", expression: value, descriptor });
        expressionMappedNames.add(name);
      } else {
        const checked = checkedOption(descriptor, value, "answer");
        if (checked !== undefined) {
          staticResolved[name] = checked;
          staticKnownNames.add(name);
        } else {
          recipeHiddenOptions.push({ name, kind: "unresolved" });
        }
      }
      continue;
    }
    const prompt = promptByName.get(name);
    if (prompt === undefined) {
      if (Object.hasOwn(compiled.snapshot.defaults, name)) {
        const def = compiled.snapshot.defaults[name];
        if (def !== undefined && Schema.is(PromptAnswer)(def)) staticResolved[name] = def;
      }
      staticKnownNames.add(name);
      continue;
    }
    if (dropped.has(name)) {
      const { staticRules, dynamicRules } = splitRules(prompt.constraints);
      const { effective, retained } = yield* narrowPrompt(prompt, staticRules, dynamicRules);
      if (retained.length === 0) {
        if (effective.default !== undefined) {
          staticResolved[name] = effective.default;
          staticKnownNames.add(name);
        } else if (effective.validate?.optional === true) {
          staticKnownNames.add(name);
        } else {
          recipeHiddenOptions.push({ name, kind: "dropped", prompt: effective });
        }
      } else {
        if (dependsOnExpressionMapped(retained)) expressionMappedDependents.add(name);
        recipeHiddenOptions.push({
          name,
          kind: "dropped",
          prompt: { ...effective, constraints: retained },
        });
      }
      continue;
    }
    // Recipe answers go into the Landofile, so a secret option takes a mapped reference, never a question.
    if (prompt.type === "secret")
      return yield* invalidManifest(`Recipe option ${prompt.name} needs an explicit option mapping.`);
    const { staticRules, dynamicRules } = splitRules(prompt.constraints);
    const { effective, retained } = yield* narrowPrompt(prompt, staticRules, dynamicRules);
    if (dependsOnExpressionMapped(retained)) expressionMappedDependents.add(name);
    const { constraints: _dropped, ...withoutConstraints } = effective;
    const candidate = yield* Schema.decodeUnknownEffect(TemplateQuestion)(withoutConstraints).pipe(
      mapFailures(() => invalidManifest(`Recipe option ${prompt.name} needs an explicit option mapping.`)),
    );
    if (retained.length > 0) recipeConstraints.set(name, retained);
    added.push(candidate);
    questionByName.set(name, candidate);
  }

  return {
    questions: added,
    questionByName,
    recipeConstraints,
    recipeInitialResolved: staticResolved,
    recipeHiddenOptions,
    expressionMappedDependents,
  } satisfies ProjectedRecipeQuestions;
});

export const recipeQuestions = Effect.fnUntraced(function* (
  compiled: ResolvedTemplateRecipe,
  part: LandoPart,
  questions: readonly TemplateQuestion[],
) {
  const mappings = part.options ?? {};
  for (const prompt of initOptionPrompts(compiled.manifest)) {
    if (Object.hasOwn(mappings, prompt.name)) continue;
    if (questions.some(({ name }) => name === prompt.name))
      return yield* invalidManifest(
        `Template question ${prompt.name} conflicts with a recipe option. Map that recipe option explicitly.`,
      );
  }
  const projected = yield* projectRecipeQuestions(compiled, mappings);
  return {
    questions: [...questions, ...projected.questions],
    recipeConstraints: projected.recipeConstraints,
    recipeInitialResolved: projected.recipeInitialResolved,
    recipeHiddenOptions: projected.recipeHiddenOptions,
    expressionMappedDependents: projected.expressionMappedDependents,
  } satisfies RecipeQuestionsResult;
});

export const prepareTemplateRecipe = Effect.fn("Template.prepareRecipe")(function* (input: {
  readonly compiled: ResolvedTemplateRecipe;
  readonly options: LandoPart["options"];
  readonly scopes: TemplateScopes;
  readonly appRoot: string;
  readonly appName: string;
  readonly explicitAnswers?: ReadonlySet<string>;
  readonly expressionMappedDependents?: ReadonlySet<string>;
}) {
  const mapped = yield* Effect.forEach(Object.entries(input.options ?? {}), ([name, value]) =>
    Effect.map(
      typeof value === "string" && value.includes("{{")
        ? evaluate(value, input.scopes)
        : Effect.succeed(value),
      (answer) => [name, answer] as const,
    ),
  );
  const prompts = initOptionPrompts(input.compiled.manifest);
  const prompted = Object.fromEntries(
    Object.entries(input.scopes.answers).flatMap(([name, value]) =>
      Object.hasOwn(input.compiled.snapshot.optionTypes, name) &&
      !Object.hasOwn(input.options ?? {}, name) &&
      !(input.expressionMappedDependents?.has(name) && !input.explicitAnswers?.has(name)) &&
      Schema.is(TemplateQuestion.fields.default.schema)(value)
        ? [[name, value]]
        : [],
    ),
  );
  const publicAnswers = yield* Effect.try({
    try: () => typedInitAnswers(input.compiled.snapshot.optionTypes, prompted, prompts),
    catch: () => invalidManifest("A recipe option answer does not match its declared type."),
  });
  const encoder = yield* Effect.promise(loadRecipeEncoder);
  const prepared = yield* prepareRecipeInit({
    appRoot: input.appRoot,
    appName: input.appName,
    compiled: input.compiled,
    encoder,
    answers: Object.fromEntries([...Object.entries(publicAnswers), ...mapped]),
  });
  if (prepared.status === "requires-input")
    return yield* invalidManifest(`The recipe requires values for: ${prepared.missing.join(", ")}.`);
  return prepared;
});
