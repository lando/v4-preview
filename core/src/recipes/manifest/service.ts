import { dirname, isAbsolute } from "node:path";
import { decodeOrFail } from "@lando/landofile/decode";
import { mapFailures } from "@lando/sdk/command-result";
import { NotImplementedError, RecipeManifestValidationError } from "@lando/sdk/errors";
import {
  RecipeManifest,
  type ValidationIssue,
  validationIssue,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { RecipeManifestService, StateStore } from "@lando/sdk/services";
import type { SourceSession } from "@lando/source-acquisition";
import { Effect, Layer, Option } from "effect";
import { resolveRecipeSource } from "../resolved-source";
import { retainedRecipeSourceStore } from "../runtime-sources";
import { invalidRecipeMessage } from "../source-parse";
import { mapSourceAcquisitionError } from "../source-session";
import { recipeTsConsent } from "../ts-consent";

export { RecipeManifestService } from "@lando/sdk/services";

const UNSUPPORTED_REMEDIATION = "Remove the section; this surface is not supported.";

// Forward-compat prompt-type gate: every published prompt type (including
// `editor`) is supported in recipes, so this set is empty. A future deferred
// prompt type is added here to fail loudly before strict decode.
const REJECTED_PROMPT_TYPES = new Set<string>();

interface UnsupportedFinding {
  readonly message: string;
}

const scanPromptUnsupported = (parsed: unknown, source: string): UnsupportedFinding | undefined => {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const prompts = obj.prompts;
  if (!Array.isArray(prompts)) return undefined;

  for (const [index, raw] of prompts.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const prompt = raw as Record<string, unknown>;
    const name = typeof prompt.name === "string" ? prompt.name : `prompts[${index}]`;
    const type = prompt.type;
    if (typeof type === "string" && REJECTED_PROMPT_TYPES.has(type)) {
      return {
        message: `Prompt type \`${type}\` in prompt "${name}" is not supported in recipes at ${source}.`,
      };
    }
  }
  return undefined;
};

const rejectUnsupportedSections = (
  source: string,
  parsed: unknown,
): Effect.Effect<unknown, NotImplementedError> => {
  const finding = scanPromptUnsupported(parsed, source);
  if (finding === undefined) return Effect.succeed(parsed);
  return Effect.fail(
    new NotImplementedError({
      message: finding.message,
      commandId: "recipe.parse",
      remediation: UNSUPPORTED_REMEDIATION,
    }),
  );
};

const recipeSourceLabel = (source: string): string => source.split(/[\\/]/).filter(Boolean).at(-1) ?? source;

const validationIssues = (source: string, cause: unknown): ReadonlyArray<ValidationIssue> =>
  validationIssuesFromCause(cause, { fallback: `Invalid ${recipeSourceLabel(source)}.` });

const validateManifest = (
  source: string,
  parsed: unknown,
): Effect.Effect<typeof RecipeManifest.Type, RecipeManifestValidationError> =>
  decodeOrFail(RecipeManifest, (cause) => {
    const issues = validationIssues(source, cause);
    return new RecipeManifestValidationError({
      message: invalidRecipeMessage(recipeSourceLabel(source), issues),
      source,
      issues,
    });
  })(parsed, { onExcessProperty: "error", errors: "all" });

/**
 * Cross-field invariants enforced after strict schema decode succeeds.
 * Kept out of the Effect Schema so error messages remain a single
 * `RecipeManifestValidationError.issues[]` shape regardless of source.
 */
const validateSemantics = (
  source: string,
  manifest: typeof RecipeManifest.Type,
): Effect.Effect<typeof RecipeManifest.Type, RecipeManifestValidationError> => {
  const issues: ValidationIssue[] = [];

  if (manifest.prompts !== undefined) {
    const seen = new Set<string>();
    for (const prompt of manifest.prompts) {
      if (seen.has(prompt.name)) {
        issues.push(validationIssue(["prompts"], `duplicate prompt name "${prompt.name}".`));
      }
      seen.add(prompt.name);
    }

    for (const [index, prompt] of manifest.prompts.entries()) {
      if (prompt.type !== "select" && prompt.type !== "multiselect") continue;
      if (prompt.choices === undefined || prompt.choices.length === 0) {
        issues.push(
          validationIssue(
            ["prompts", index],
            `("${prompt.name}", type: ${prompt.type}): choices must be a non-empty list.`,
          ),
        );
      }
    }
  }

  if (issues.length === 0) return Effect.succeed(manifest);
  return Effect.fail(
    new RecipeManifestValidationError({
      message: invalidRecipeMessage(recipeSourceLabel(source), issues),
      source,
      issues,
    }),
  );
};

const validateRecipeManifestObject = (
  source: string,
  parsed: unknown,
): Effect.Effect<typeof RecipeManifest.Type, RecipeManifestValidationError | NotImplementedError> =>
  rejectUnsupportedSections(source, parsed).pipe(
    Effect.flatMap((value) => validateManifest(source, value)),
    Effect.flatMap((manifest) => validateSemantics(source, manifest)),
  );

const parseWithSources = Effect.fn("RecipeManifestService.parseWithSources")(function* (
  source: string,
  content: string,
  sources: SourceSession | undefined,
) {
  const resolution = yield* resolveRecipeSource(
    {
      id: source,
      source,
      manifestYaml: content,
      root: isAbsolute(source) ? dirname(source) : undefined,
    },
    {
      // The manifest service has no host terminal to consent through.
      recipeTsConsent: recipeTsConsent.refuse("caller-not-authorized"),
      ...(sources === undefined ? {} : { sources }),
    },
  );
  const { compileResolvedRecipeSource } = yield* Effect.promise(() => import("../compiled-source"));
  const manifest = yield* compileResolvedRecipeSource(resolution);
  return yield* validateSemantics(source, manifest);
});

const parseRecipe = Effect.fn("RecipeManifestService.parse")(function* (source: string, content: string) {
  const state = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(state)) {
    return yield* parseWithSources(source, content, undefined);
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const store = (yield* retainedRecipeSourceStore()).store;
      const sources = yield* store.session.pipe(mapFailures((error) => mapSourceAcquisitionError(error)));
      return yield* parseWithSources(source, content, sources);
    }),
  ).pipe(Effect.provideService(StateStore, state.value));
});

const recipeManifestService = RecipeManifestService.of({
  parse: parseRecipe,
});

export const layer = Layer.succeed(RecipeManifestService, recipeManifestService);

export { parseRecipe, validateRecipeManifestObject };
