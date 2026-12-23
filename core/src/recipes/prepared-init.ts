import { join } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { LANDOFILE_NAME, LANDOFILE_TS_NAME } from "@lando/landofile/discovery";
import { mapFailures } from "@lando/sdk/command-result";
import { evaluateTemplateEither, parseExpressionEither } from "@lando/sdk/expressions";
import {
  optionValueMatchesDescriptor,
  validateOptionValues,
  validateRecipeSecretPrompts,
} from "@lando/sdk/recipes";
import { AbsolutePath, ConfigTranslateSecretReference } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { recipeAssetDigest } from "./builtin/snapshot-asset.ts";
import { makeCompiledRecipeDecomposer } from "./compiled-decomposer.ts";
import { makeRecipeLandofileEncoder } from "./init-pipeline/encoding.ts";
import { type RecipeInitBlockedError, blocked } from "./init-pipeline/errors.ts";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "./init-pipeline/files.ts";
import type {
  PreparedRecipeInit,
  RecipeInitPreparationRequest,
  RecipeInitPreview,
} from "./prepared-init-types.ts";
import { snapshotRecipeInitData } from "./prepared-init-types.ts";
import { parseSecretBindingField } from "./secret-binding-field.ts";
import { planRecipeSupportFiles, renderRecipeSupportFiles } from "./support-files";

export type {
  PreparedRecipeInit,
  RecipeInitPreparationRequest,
  RecipeInitPreview,
  RecipeInitReview,
} from "./prepared-init-types.ts";

const prepareRecipeInputs = Effect.fn("RecipeInit.prepareInputs")(function* (
  input: Omit<RecipeInitPreparationRequest, "answers">,
) {
  const { secretAnswers: suppliedSecrets, ...request } = input;
  const secretAnswers = snapshotRecipeInitData(suppliedSecrets ?? {});
  const { compiled } = request;
  const appRoot = yield* canonicalMissingAppRoot(request.appRoot).pipe(
    mapFailures(() => blocked("validate")),
  );
  const destinationAnchor = yield* Effect.tryPromise({
    try: () => observeInitDestinationAnchor(appRoot),
    catch: () => blocked("validate"),
  });
  const manifest = compiled.manifest;
  const snapshot = compiled.snapshot;
  const secrets = yield* Effect.fromResult(validateRecipeSecretPrompts(manifest)).pipe(
    mapFailures(() => blocked("secret-prompts")),
  );
  const secretNames = new Set(secrets.map(({ promptName }) => promptName));
  for (const [name, reference] of Object.entries(secretAnswers)) {
    if (
      !secretNames.has(name) ||
      !Schema.is(ConfigTranslateSecretReference)({
        disposition: "secret-store",
        reference,
      })
    )
      return yield* Effect.fail(blocked("secret-prompts"));
  }
  for (const { disposition } of secrets) {
    if (parseSecretBindingField(disposition.field) === undefined)
      return yield* Effect.fail(blocked("secret-prompts"));
  }
  const supportFiles = yield* planRecipeSupportFiles(compiled.files, appRoot);
  // Destination conflicts are the inspection's view, not a read of the candidate being linted.
  const pathObservations = new Map<string, Promise<boolean>>();
  const existingPaths = (paths: readonly string[]) =>
    Effect.tryPromise({
      try: async () =>
        (
          await Promise.all(
            paths.map(async (path) => {
              let observation = pathObservations.get(path);
              if (observation === undefined) {
                observation = inspectInitOutputPath(join(appRoot, path));
                pathObservations.set(path, observation);
              }
              return (await observation) ? path : undefined;
            }),
          )
        ).filter((path): path is string => path !== undefined),
      catch: () => blocked("validate"),
    });
  const encode = yield* makeRecipeLandofileEncoder({
    ...request,
    appRoot,
    manifest,
    secretAnswers,
    decomposer: makeCompiledRecipeDecomposer(manifest, {
      source: manifest.id,
      appRoot: AbsolutePath.make(appRoot),
    }),
  });
  return {
    appRoot,
    appName: request.appName,
    destinationAnchor,
    snapshot,
    manifest,
    secretAnswers,
    secretNames,
    supportFiles,
    existingPaths,
    encode,
  };
});

const prepareRecipeAnswers = Effect.fn("RecipeInit.prepare")(function* (
  shared: Effect.Success<ReturnType<typeof prepareRecipeInputs>>,
  input: RecipeInitPreparationRequest["answers"],
): Effect.fn.Return<
  | PreparedRecipeInit
  | {
      readonly status: "requires-input";
      readonly missing: readonly string[];
      readonly conflicts: readonly string[];
    },
  RecipeInitBlockedError
> {
  const {
    appRoot,
    appName,
    destinationAnchor,
    snapshot,
    manifest,
    secretAnswers,
    secretNames,
    supportFiles,
    existingPaths,
    encode,
  } = shared;
  const supplied = Object.fromEntries(Object.entries(input).filter(([name]) => name !== "name"));
  const missing = Object.entries(snapshot.optionTypes)
    .filter(
      ([name, descriptor]) =>
        !Object.hasOwn(supplied, name) &&
        !Object.hasOwn(snapshot.defaults, name) &&
        !optionValueMatchesDescriptor(descriptor, undefined),
    )
    .map(([name]) => name);
  for (const name of secretNames) {
    if (!Object.hasOwn(secretAnswers, name)) missing.push(name);
  }
  // Reject supplied bad/unknown options even when another answer is missing.
  const presentTypes = Object.fromEntries(
    Object.entries(snapshot.optionTypes).filter(([name]) => !missing.includes(name)),
  );
  const answers = yield* Effect.fromResult(
    validateOptionValues(presentTypes, snapshot.defaults, supplied),
  ).pipe(mapFailures(() => blocked("validate")));
  const conflicts = yield* existingPaths([LANDOFILE_NAME, LANDOFILE_TS_NAME]);
  if (missing.length > 0) return { status: "requires-input", missing, conflicts } as const;
  const evaluateWhen = (when: string | undefined): boolean => {
    if (when === undefined) return true;
    const parsed = parseExpressionEither(when.includes("{{") ? when : `{{ ${when} }}`, {
      filePath: manifest.id,
    });
    if (Result.isFailure(parsed)) throw new RangeError("Invalid recipe condition.");
    const result = evaluateTemplateEither(
      parsed.success,
      { options: answers },
      {
        budget: { maxSteps: 10000, maxDepth: 64, maxOutputBytes: 65536, maxCollectionSize: 1000 },
      },
    );
    if (Result.isFailure(result) || typeof result.success !== "boolean")
      throw new RangeError("Invalid recipe condition.");
    return result.success;
  };
  const staticFiles = yield* renderRecipeSupportFiles({
    plan: supportFiles,
    appName,
    answers,
    evaluateWhen,
  });
  const encoded = yield* encode(answers);
  const outputs = yield* Effect.try({
    try: () => {
      const candidates = [
        { destination: LANDOFILE_NAME, content: new TextEncoder().encode(encoded.text), mode: 0o644 },
        ...staticFiles,
      ];
      return Object.freeze(
        candidates.map((candidate) => {
          const bytes = candidate.content.slice();
          return Object.freeze({
            destination: candidate.destination,
            mode: candidate.mode,
            digest: recipeAssetDigest(bytes),
            byteLength: bytes.byteLength,
            get content() {
              return bytes.slice();
            },
          });
        }),
      );
    },
    catch: () => blocked("validate"),
  });
  const scaffoldPaths = staticFiles.map(({ destination }) => destination);
  const skippedScaffold = (yield* existingPaths(scaffoldPaths)).length > 0 ? scaffoldPaths : [];
  const messages = yield* Effect.try({
    try: () =>
      (manifest.messages ?? [])
        .filter(({ when }) => evaluateWhen(when))
        .map(({ text }) => encoded.redact(text)),
    catch: () => blocked("validate"),
  });
  const authorized = outputs.filter(({ destination }) => !skippedScaffold.includes(destination));
  const preview: RecipeInitPreview = snapshotRecipeInitData({
    landofile: encoded.redact(encoded.text),
    outputs: authorized.map(({ destination, mode, digest, byteLength }) => ({
      destination,
      mode,
      digest,
      bytes: byteLength,
    })),
    messages,
    conflicts,
    skippedScaffold,
  });
  return Object.freeze({
    appRoot,
    appName,
    source: encoded.source,
    destinationAnchor,
    answers: snapshotRecipeInitData(answers),
    status: "ready",
    outputs: Object.freeze(authorized),
    candidateOutputs: outputs,
    messages: Object.freeze(messages),
    skippedScaffold: preview.skippedScaffold,
    conflicts: preview.conflicts,
    diagnostics: encoded.diagnostics,
    preview,
    redact: encoded.redact,
  } satisfies PreparedRecipeInit);
});

export const makeRecipeInitPreparation = (input: Omit<RecipeInitPreparationRequest, "answers">) =>
  Effect.map(
    prepareRecipeInputs(input),
    (shared) => (answers: RecipeInitPreparationRequest["answers"]) =>
      Effect.suspend(() => prepareRecipeAnswers(shared, snapshotRecipeInitData(answers))),
  );

export const prepareRecipeInit = Effect.fnUntraced(function* ({
  answers,
  ...request
}: RecipeInitPreparationRequest) {
  const captured = snapshotRecipeInitData(answers);
  const shared = yield* prepareRecipeInputs(request);
  return yield* prepareRecipeAnswers(shared, captured);
});
