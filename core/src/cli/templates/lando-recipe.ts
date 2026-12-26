import { join } from "node:path";
import { type TemplateScopes, evaluate, invalidManifest } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplatePolicyError } from "@lando/sdk/errors";
import { TemplateQuestion, type TemplateSource } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Schema } from "effect";
import { compileResolvedRecipe } from "../../recipes/compiled-source";
import { prepareRecipeInit } from "../../recipes/prepared-init";
import { resolveRecipeSource } from "../../recipes/resolved-source";
import { resolveRecipeRef } from "../../recipes/source";
import { recipeTsConsent } from "../../recipes/ts-consent";
import { initOptionPrompts, typedInitAnswers } from "../commands/init-option-answers";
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

export const recipeQuestions = Effect.fnUntraced(function* (
  compiled: ResolvedTemplateRecipe,
  part: LandoPart,
  questions: readonly TemplateQuestion[],
) {
  const mappings = part.options ?? {};
  const prompts = initOptionPrompts(compiled.manifest);
  for (const name of Object.keys(mappings)) {
    if (!Object.hasOwn(compiled.snapshot.optionTypes, name))
      return yield* invalidManifest(`Unknown mapped recipe option ${name}.`);
  }
  const added: TemplateQuestion[] = [];
  for (const prompt of prompts) {
    if (Object.hasOwn(mappings, prompt.name)) continue;
    if (questions.some(({ name }) => name === prompt.name))
      return yield* invalidManifest(
        `Template question ${prompt.name} conflicts with a recipe option. Map that recipe option explicitly.`,
      );
    // Recipe answers go into the Landofile, so a secret option takes a mapped reference, never a question.
    if (prompt.type === "secret")
      return yield* invalidManifest(`Recipe option ${prompt.name} needs an explicit option mapping.`);
    const candidate = yield* Schema.decodeUnknownEffect(TemplateQuestion)(prompt).pipe(
      mapFailures(() => invalidManifest(`Recipe option ${prompt.name} needs an explicit option mapping.`)),
    );
    added.push(candidate);
  }
  return [...questions, ...added];
});

export const prepareTemplateRecipe = Effect.fn("Template.prepareRecipe")(function* (input: {
  readonly compiled: ResolvedTemplateRecipe;
  readonly options: LandoPart["options"];
  readonly scopes: TemplateScopes;
  readonly appRoot: string;
  readonly appName: string;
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
