import {
  assessTranslateExpectations,
  orderTranslateDiagnostics,
} from "@lando/engine/planner/home-expectations";
import * as ConfigTranslatorRegistryLayer from "@lando/engine/plugins/config-translator-registry";
import { runConfigTranslator } from "@lando/landofile/config-translate";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { containsReservedBinding, encodeExpressionLiteral } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { selectRecipeVariants, validateRecipeSecretPrompts } from "@lando/sdk/recipes";
import {
  type ConfigTranslateDiagnostic,
  ConfigTranslateRecipeRequestInput,
  LandofileAuthoringFragment,
} from "@lando/sdk/schema";
import { ConfigTranslatorRegistry } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { RECIPE_TRANSLATOR_ID } from "../config-translator.ts";
import type { RecipeLandofilePreviewRequest } from "../init-pipeline.ts";
import { snapshotRecipeInitData } from "../prepared-init-types.ts";
import { makeRecipeTranslatorModule } from "../translator-module.ts";
import { RecipeInitBlockedError, blocked } from "./errors.ts";
import { secretReference } from "./secrets.ts";

type RecipeEncodingRequest = Omit<RecipeLandofilePreviewRequest, "answers">;

const loadRecipeTranslation = Effect.fnUntraced(function* (request: RecipeEncodingRequest) {
  const service = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: { ...process.env } };
  const redactor = Option.isSome(service)
    ? yield* service.value.forProfile("secrets", options)
    : createStandaloneRedactor("secrets", options);
  const module = yield* Effect.try({
    try: () =>
      makeRecipeTranslatorModule({
        decomposers: new Map([[request.manifest.id, request.decomposer]]),
        redactor,
      }),
    catch: () => blocked("translate"),
  });
  const translators = yield* Effect.flatMap(ConfigTranslatorRegistry, (registry) => registry.list).pipe(
    Effect.provide(ConfigTranslatorRegistryLayer.layerOf([module])),
    mapFailures(() => blocked("translate")),
  );
  const translator = translators.find(({ id }) => id === RECIPE_TRANSLATOR_ID);
  if (translator === undefined) return yield* Effect.fail(blocked("translate"));
  return { translator, redact: (text: string) => redactor.redactString(text) };
});

/** Keep the registry and render ports for one inspection or init; decode each answer's request. */
export const makeRecipeLandofileEncoder = Effect.fnUntraced(function* (request: RecipeEncodingRequest) {
  const translation = yield* Effect.cached(loadRecipeTranslation(request));
  return (answers: RecipeLandofilePreviewRequest["answers"]) =>
    encodeRecipeLandofile({ ...request, answers }, translation);
});

const encodeRecipeLandofile = Effect.fnUntraced(function* (
  request: RecipeLandofilePreviewRequest,
  translation: ReturnType<typeof loadRecipeTranslation>,
): Effect.fn.Return<
  {
    readonly source: typeof LandofileAuthoringFragment.Type;
    readonly text: string;
    readonly diagnostics: readonly ConfigTranslateDiagnostic[];
    readonly redact: (text: string) => string;
  },
  RecipeInitBlockedError
> {
  const validated = validateRecipeSecretPrompts(request.manifest);
  if (Result.isFailure(validated)) return yield* Effect.fail(blocked("secret-prompts"));
  if (validated.success.some(({ promptName }) => Object.hasOwn(request.answers, promptName)))
    return yield* Effect.fail(blocked("secret-prompts"));
  const references = yield* Effect.try({
    try: () =>
      Object.fromEntries(
        validated.success.map(({ promptName, disposition }) => [
          promptName,
          secretReference(disposition, request.secretAnswers?.[promptName]),
        ]),
      ),
    catch: () => blocked("secret-prompts"),
  });
  const input = yield* Schema.decodeUnknownEffect(ConfigTranslateRecipeRequestInput)({
    _tag: "recipe-request",
    recipe: { id: request.manifest.id, version: request.manifest.version },
    sourceId: `recipe:${request.manifest.id}@${request.manifest.version}`,
    answers: request.answers,
    secretAnswers: references,
  }).pipe(mapFailures(() => blocked("translate")));
  const { translator, redact } = yield* translation;
  const translated = yield* Effect.suspend(() => runConfigTranslator(translator, input)).pipe(
    mapFailures(
      (error) =>
        new RecipeInitBlockedError({
          stage: "translate",
          message: error.message,
          remediation: error.remediation,
        }),
    ),
  );
  const output = translated.outputs[0];
  if (translated.outputs.length !== 1 || output?.targetLayer !== "canonical")
    return yield* Effect.fail(blocked("validate"));
  const mapping = output.fragment;
  if (!isPlainRecord(mapping) || containsReservedBinding(mapping))
    return yield* Effect.fail(blocked("validate"));
  // The app name is data: written as literal text, it reloads as exactly that name.
  const { variants, ...base } = mapping;
  const root = selectRecipeVariants({ ...base, name: encodeExpressionLiteral(request.appName) }, {});
  if (Result.isFailure(root)) return yield* Effect.fail(blocked("validate"));
  const fragment = snapshotRecipeInitData(
    variants === undefined ? root.success : { ...root.success, variants },
  );
  const selected =
    variants === undefined
      ? root
      : selectRecipeVariants(fragment, { ...request.manifest.snapshot?.defaults, ...request.answers });
  if (Result.isFailure(selected))
    return yield* Effect.fail(
      new RecipeInitBlockedError({
        stage: "validate",
        message: selected.failure,
        remediation: "Use a whole boolean expression over recipe options in each variant condition.",
      }),
    );
  const context = snapshotRecipeInitData(selected.success);
  const source = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(context, {
    onExcessProperty: "error",
  }).pipe(
    Effect.map(snapshotRecipeInitData),
    mapFailures(() => blocked("validate")),
  );
  const encode = request.encoder.encode;
  if (encode === undefined) return yield* Effect.fail(blocked("encode"));
  const encoded = yield* Effect.suspend(() =>
    encode({ context, fragment, recipeOptionTypes: request.manifest.snapshot?.optionTypes ?? {} }),
  ).pipe(Effect.catch(() => Effect.fail(blocked("encode"))));
  const text = encoded.text;
  const encoderDiagnostics = snapshotRecipeInitData(encoded.diagnostics);
  const assessmentDiagnostics = yield* assessTranslateExpectations(translated.expectations, context);
  const diagnostics = orderTranslateDiagnostics(
    [...translated.diagnostics, ...encoderDiagnostics, ...assessmentDiagnostics],
    [input.sourceId],
  ).map((diagnostic) => ({
    ...diagnostic,
    message: redact(diagnostic.message),
    ...(diagnostic.remediation === undefined ? {} : { remediation: redact(diagnostic.remediation) }),
  }));
  if (diagnostics.some(({ kind }) => kind === "unsupported" || kind === "non-portable"))
    return yield* Effect.fail(blocked("diagnostics"));
  return { source, text, diagnostics: snapshotRecipeInitData(diagnostics), redact };
});
