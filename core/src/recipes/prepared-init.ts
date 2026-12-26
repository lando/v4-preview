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
import { encodeRecipeLandofile } from "./init-pipeline/encoding.ts";
import { type RecipeInitBlockedError, blocked } from "./init-pipeline/errors.ts";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "./init-pipeline/files.ts";
import type {
  PreparedRecipeInit,
  RecipeInitPreparationRequest,
  RecipeInitPreview,
} from "./prepared-init-types.ts";
import { snapshotRecipeInitData } from "./prepared-init-types.ts";
import {
  constraintReferencedOptions,
  evaluatePromptConstraints,
  excludedAnswerMessage,
} from "./prompts/constraints.ts";
import { parseSecretBindingField } from "./secret-binding-field.ts";
import { planRecipeSupportFiles, renderRecipeSupportFiles } from "./support-files";

export type {
  PreparedRecipeInit,
  RecipeInitPreparationRequest,
  RecipeInitPreview,
  RecipeInitReview,
} from "./prepared-init-types.ts";

export const prepareRecipeInit = Effect.fn("RecipeInit.prepare")(function* (
  input: RecipeInitPreparationRequest,
): Effect.fn.Return<
  | PreparedRecipeInit
  | {
      readonly status: "requires-input";
      readonly missing: readonly string[];
      readonly conflicts: readonly string[];
    },
  RecipeInitBlockedError
> {
  const { secretAnswers: suppliedSecrets, ...inputWithoutSecrets } = input;
  const request = { ...inputWithoutSecrets, answers: snapshotRecipeInitData(input.answers) };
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
  const supplied = Object.fromEntries(Object.entries(request.answers).filter(([name]) => name !== "name"));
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
  const rawAnswers = yield* Effect.fromResult(
    validateOptionValues(presentTypes, snapshot.defaults, supplied),
  ).pipe(mapFailures(() => blocked("validate")));
  const answers: Record<string, (typeof rawAnswers)[string]> = { ...rawAnswers };
  const promptNames = new Set((manifest.prompts ?? []).map(({ name }) => name));
  const missingSet = new Set(missing);
  const unresolved = new Set(missing);
  const resolved: Record<string, (typeof rawAnswers)[string]> = Object.fromEntries(
    Object.entries(rawAnswers).filter(([name]) => !promptNames.has(name)),
  );
  for (const prompt of manifest.prompts ?? []) {
    if (prompt.constraints !== undefined && prompt.constraints.length > 0 && unresolved.size > 0) {
      let waitsOnUnresolved = false;
      for (const referenced of constraintReferencedOptions(prompt)) {
        if (unresolved.has(referenced)) {
          waitsOnUnresolved = true;
          break;
        }
      }
      if (waitsOnUnresolved) {
        unresolved.add(prompt.name);
        continue;
      }
    }
    const evaluated = evaluatePromptConstraints(prompt, resolved);
    if (evaluated.kind === "empty" || evaluated.kind === "invalid") {
      return yield* Effect.fail(blocked("validate"));
    }
    if (!Object.hasOwn(answers, prompt.name)) continue;
    const current = answers[prompt.name];
    if (current === undefined) continue;
    const violation = excludedAnswerMessage(current, evaluated.excluded);
    if (violation === undefined) {
      resolved[prompt.name] = current;
      continue;
    }
    if (Object.hasOwn(supplied, prompt.name)) return yield* Effect.fail(blocked("validate"));
    const promoted = evaluated.prompt.default;
    const descriptor = presentTypes[prompt.name];
    if (promoted === undefined) {
      delete answers[prompt.name];
      if (descriptor === undefined || !optionValueMatchesDescriptor(descriptor, undefined)) {
        missing.push(prompt.name);
        missingSet.add(prompt.name);
        unresolved.add(prompt.name);
      }
      continue;
    }
    if (descriptor !== undefined && !optionValueMatchesDescriptor(descriptor, promoted)) {
      return yield* Effect.fail(blocked("validate"));
    }
    answers[prompt.name] = promoted;
    resolved[prompt.name] = promoted;
  }
  const existingPaths = (paths: readonly string[]) =>
    Effect.tryPromise({
      try: async () =>
        (
          await Promise.all(
            paths.map(async (path) =>
              (await inspectInitOutputPath(join(appRoot, path))) ? path : undefined,
            ),
          )
        ).filter((path): path is string => path !== undefined),
      catch: () => blocked("validate"),
    });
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
    appName: request.appName,
    answers,
    evaluateWhen,
  });
  const encoded = yield* encodeRecipeLandofile({
    ...request,
    appRoot,
    manifest,
    secretAnswers,
    answers,
    decomposer: makeCompiledRecipeDecomposer(manifest, {
      source: manifest.id,
      appRoot: AbsolutePath.make(appRoot),
    }),
  });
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
    appName: request.appName,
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
