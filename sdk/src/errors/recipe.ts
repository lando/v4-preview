import { Effect, Schema } from "effect";

import { ValidationIssue } from "../schema/validation-issue.ts";

import { interactionRequiredFields, promptValidationFields } from "./interaction.ts";

export class RecipeError extends Schema.TaggedError<RecipeError>()("RecipeError", {
  message: Schema.String,
  recipe: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

export class RecipeExtendsError extends Schema.TaggedError<RecipeExtendsError>()("RecipeExtendsError", {
  message: Schema.String,
  chain: Schema.Array(Schema.String),
  kind: Schema.Literals(["cycle", "depth", "parent-not-found"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/**
 * A local `recipe.ts` was not evaluated because nobody with authority consented:
 * the user declined, the invocation could not ask, or the caller cannot grant
 * host code execution at all (MCP, Landofile event steps). `path` is the
 * canonical recipe.ts path.
 */
export class RecipeTrustRequiredError extends Schema.TaggedError<RecipeTrustRequiredError>()(
  "RecipeTrustRequiredError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    path: Schema.String,
    reason: Schema.Literals(["declined", "non-interactive", "caller-not-authorized"]),
  },
) {}

export class RecipeMissingPluginError extends Schema.TaggedError<RecipeMissingPluginError>()(
  "RecipeMissingPluginError",
  {
    message: Schema.String,
    recipe: Schema.String,
    missing: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class RecipeManifestNotFoundError extends Schema.TaggedError<RecipeManifestNotFoundError>()(
  "RecipeManifestNotFoundError",
  {
    message: Schema.String,
    source: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
      Schema.withConstructorDefault(
        Effect.succeed("Point the recipe source at a directory containing recipe.yml or recipe.ts."),
      ),
    ),
  },
) {}

export class RecipeSourceError extends Schema.TaggedError<RecipeSourceError>()("RecipeSourceError", {
  message: Schema.String,
  source: Schema.String,
  kind: Schema.Literals([
    "clone-failed",
    "auth",
    "subpath-invalid",
    "subpath-missing",
    "cache",
    "unsupported-source",
    "missing-url",
    "missing-package",
    "download-failed",
    "checksum-mismatch",
    "checksum-unverified",
    "extract-failed",
    "registry-failed",
    "package-not-found",
    "version-not-found",
    "integrity-mismatch",
    "integrity-missing",
    "missing-id",
    "recipe-not-found",
    "registry-invalid",
    "missing-executable",
  ]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  retryAfterMs: Schema.optional(
    Schema.Number.annotate({
      description:
        "Server-requested Retry-After wait in milliseconds from a 429/503 response; absent when no valid hint was sent.",
    }),
  ),
  cause: Schema.optional(Schema.Unknown),
}) {}

export class RecipeManifestParseError extends Schema.TaggedError<RecipeManifestParseError>()(
  "RecipeManifestParseError",
  {
    message: Schema.String,
    source: Schema.String,
    line: Schema.UndefinedOr(Schema.Number),
    column: Schema.UndefinedOr(Schema.Number),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class RecipeManifestValidationError extends Schema.TaggedError<RecipeManifestValidationError>()(
  "RecipeManifestValidationError",
  {
    message: Schema.String,
    source: Schema.String,
    issues: Schema.Array(ValidationIssue),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
      Schema.withConstructorDefault(
        Effect.succeed("Correct the reported fields in the recipe manifest source file."),
      ),
    ),
  },
) {}

export class InitTargetExistsError extends Schema.TaggedError<InitTargetExistsError>()(
  "InitTargetExistsError",
  {
    message: Schema.String,
    path: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class RecipeMissingAnswerError extends Schema.TaggedError<RecipeMissingAnswerError>()(
  "RecipeMissingAnswerError",
  { ...interactionRequiredFields },
) {}

export class RecipePromptValidationError extends Schema.TaggedError<RecipePromptValidationError>()(
  "RecipePromptValidationError",
  { ...promptValidationFields },
) {}

/**
 * Reports a recipe decomposition failure when options, secret references, or
 * generated fragments are invalid, or the requested recipe is missing.
 */
export class RecipeDecomposeError extends Schema.TaggedError<RecipeDecomposeError>()("RecipeDecomposeError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  recipeId: Schema.String,
  reason: Schema.Literals([
    "option-type",
    "missing-recipe",
    "unsupported-option",
    "invalid-secret-reference",
    "fragment-invalid",
  ]),
  path: Schema.optional(Schema.String),
}) {}

/**
 * A Lando 3 `recipe:` id with no bundled Lando 4 counterpart: a hoster recipe,
 * unknown id, or major with no shipped version. Carried in ConfigTranslateError.cause
 * because ConfigTranslatorShape.translate pins its error channel.
 */
export class Lando3UnsupportedRecipeError extends Schema.TaggedError<Lando3UnsupportedRecipeError>()(
  "Lando3UnsupportedRecipeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    recipeId: Schema.String,
    sourceLayer: Schema.String,
    reason: Schema.Literals(["hoster", "unknown", "non-string", "no-v4-version", "invalid-option"]),
    keyPath: Schema.Array(Schema.String),
  },
) {}

/**
 * Reports invalid recipe provenance when its identity, version, or service map
 * does not match the recipe, or the provenance record is malformed.
 */
export class RecipeProvenanceError extends Schema.TaggedError<RecipeProvenanceError>()(
  "RecipeProvenanceError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    reason: Schema.Literals([
      "identity-mismatch",
      "version-mismatch",
      "service-map-not-injective",
      "malformed",
    ]),
    path: Schema.optional(Schema.String),
  },
) {}

/**
 * Reports a recipe snapshot failure when a snapshot is missing, its assets or
 * rendered output are invalid, rendering exceeds the allowed scope or limits, or an authored
 * literal is refused where the generated Landofile would refuse it (`authored-value-refused`, whose
 * message and remediation hold no option or secret values).
 */
export class RecipeSnapshotError extends Schema.TaggedError<RecipeSnapshotError>()("RecipeSnapshotError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  recipeId: Schema.String,
  reason: Schema.Literals([
    "template-scope",
    "helper-forbidden",
    "budget-exceeded",
    "depth-exceeded",
    "option-type-unsupported",
    "missing-snapshot",
    "asset-invalid",
    "render-output-invalid",
    "authored-value-refused",
  ]),
  path: Schema.optional(Schema.String),
}) {}

/**
 * Reports an invalid recipe migration chain when family, version, snapshot, or
 * hunk checks fail, or a migration declares a callable apply operation.
 */
export class RecipeMigrationChainError extends Schema.TaggedError<RecipeMigrationChainError>()(
  "RecipeMigrationChainError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    family: Schema.String,
    reason: Schema.Literals([
      "family-mismatch",
      "reverse",
      "gap",
      "fork",
      "overlap",
      "cycle",
      "duplicate",
      "identity-drift",
      "snapshot-mismatch",
      "hunk-id-mismatch",
      "hunk-id-collision",
      "callable-apply",
    ]),
    from: Schema.optional(Schema.String),
    to: Schema.optional(Schema.String),
  },
) {}

/**
 * Reports an invalid recipe secret disposition when a prompt has no unique
 * disposition, declares a default value, or names a blank secret-store field.
 */
export class RecipeSecretDispositionError extends Schema.TaggedError<RecipeSecretDispositionError>()(
  "RecipeSecretDispositionError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    recipeId: Schema.String,
    promptName: Schema.String,
    reason: Schema.Literals(["missing", "multiple", "default-value", "blank-field"]),
  },
) {}
