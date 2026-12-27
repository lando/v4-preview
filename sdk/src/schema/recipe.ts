import { Schema } from "effect";

import { DeprecationNotice } from "./deprecation.ts";
import { PromptChoice, PromptChoiceConstraint, PromptType, PromptValidate } from "./prompt.ts";
import { RecipeId, RecipeOptionValue, RecipeVersion } from "./recipe-identity.ts";
import { RecipeMigration, RecipeSnapshot } from "./recipe-snapshot.ts";
import type { RecipeSource } from "./recipe-source.ts";

export { RecipeId, RecipeVersion } from "./recipe-identity.ts";

/** Recipe-prompt type — the generalized {@link PromptType} vocabulary. */
export const RecipePromptType = PromptType;
export type RecipePromptType = PromptType;

/** Recipe-prompt choice — the generalized {@link PromptChoice}. */
export const RecipePromptChoice = PromptChoice;
export type RecipePromptChoice = PromptChoice;

/** Recipe-prompt validation — the generalized {@link PromptValidate}. */
export const RecipePromptValidate = PromptValidate;
export type RecipePromptValidate = PromptValidate;

/** The approved stored-secret reference destination for a recipe prompt. */
export const RecipeSecretDisposition = Schema.Struct({
  kind: Schema.Literal("secret-store"),
  field: Schema.String.pipe(Schema.check(Schema.isMinLength(1))).annotate({
    description: "Field that receives the approved stored-secret reference.",
  }),
});
export type RecipeSecretDisposition = typeof RecipeSecretDisposition.Type;

/** Recipe prompt — {@link PromptSpec} fields plus the recipe-only `when:`/`deprecated:` keys. */
export const RecipePrompt = Schema.Struct({
  name: Schema.String,
  type: PromptType,
  message: Schema.String,
  default: Schema.optionalKey(RecipeOptionValue),
  when: Schema.optionalKey(Schema.String),
  validate: Schema.optionalKey(PromptValidate),
  choices: Schema.optionalKey(Schema.Array(PromptChoice)),
  constraints: Schema.optionalKey(
    Schema.Array(PromptChoiceConstraint).annotate({
      description: "Conditional rules disallowing incompatible choices based on earlier answers.",
    }),
  ),
  deprecated: Schema.optionalKey(DeprecationNotice),
  disposition: Schema.optionalKey(
    RecipeSecretDisposition.annotate({
      description: "Required on a secret prompt; forbidden elsewhere. Names the single allowed destination.",
    }),
  ),
}).pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      if (value.type === "secret") {
        if (value.disposition === undefined) {
          return {
            path: ["disposition"],
            issue: `Secret prompt "${value.name}" must declare exactly one disposition.`,
          };
        }
        if (value.default !== undefined) {
          return {
            path: ["default"],
            issue: `Secret prompt "${value.name}" must not declare a default value.`,
          };
        }
        return true;
      }
      if (value.disposition !== undefined) {
        return {
          path: ["disposition"],
          issue: `Prompt "${value.name}" is not a secret prompt and must not declare a disposition.`,
        };
      }
      return true;
    }),
  ),
);
export type RecipePrompt = typeof RecipePrompt.Type;

/** Authoring-only prompt drop — consumed by flatten on raw objects before RecipeManifest decode. */
export const RecipePromptDrop = Schema.Struct({
  name: Schema.String.annotate({
    description: "Prompt name to remove from the inherited parent recipe.",
  }),
  drop: Schema.Literal(true).annotate({
    description: "When true, remove the named parent prompt instead of merging it.",
  }),
});
export type RecipePromptDrop = typeof RecipePromptDrop.Type;

/** Recipe file-manifest entry. */
export const RecipeFile = Schema.Struct({
  src: Schema.String,
  dest: Schema.String,
  when: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String),
});
export type RecipeFile = typeof RecipeFile.Type;

/** A next-step message emitted after successful recipe publication. */
export const RecipeMessage = Schema.Struct({
  text: Schema.String.annotate({ description: "Next-step message shown after publication." }),
  when: Schema.optionalKey(
    Schema.String.annotate({ description: "Optional boolean condition over recipe options." }),
  ),
}).annotate({ identifier: "RecipeMessage", description: "A message emitted after recipe publication." });
export type RecipeMessage = typeof RecipeMessage.Type;

/** Recipe requires — supported pre-conditions. */
export const RecipeRequires = Schema.Struct({
  lando: Schema.optionalKey(Schema.String),
  hostTools: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RecipeRequires = typeof RecipeRequires.Type;

/** Recipe manifest — the parsed `recipe.yml`. */
export const RecipeManifest = Schema.Struct({
  id: RecipeId,
  title: Schema.String.annotate({ description: "Human-readable recipe title." }),
  description: Schema.String.annotate({ description: "Short summary of what this recipe sets up." }),
  version: RecipeVersion,
  extends: Schema.optionalKey(
    Schema.String.annotate({
      description: "Parent recipe id or path flattened into this recipe before validation.",
    }),
  ),
  deprecated: Schema.optionalKey(DeprecationNotice).annotate({
    description: "Optional deprecation notice for this recipe.",
  }),
  authors: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Recipe authors or maintainers.",
  }),
  tags: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Searchable classification tags for this recipe.",
  }),
  requires: Schema.optionalKey(RecipeRequires).annotate({
    description: "Plugin and runtime requirements for this recipe.",
  }),
  prompts: Schema.optionalKey(Schema.Array(RecipePrompt)).annotate({
    description: "Interactive prompts collected during recipe initialization.",
  }),
  files: Schema.optionalKey(Schema.Array(RecipeFile)).annotate({
    description: "Files materialized when initializing from this recipe.",
  }),
  messages: Schema.optionalKey(
    Schema.Array(RecipeMessage).annotate({
      description: "Ordered next-step messages shown after publication.",
    }),
  ),
  snapshot: Schema.optionalKey(
    RecipeSnapshot.annotate({
      description:
        "Declarative data that renders this version's authoring output without running recipe code.",
    }),
  ),
  migrations: Schema.optionalKey(
    Schema.Array(RecipeMigration).annotate({
      description: "Ordered declarative edges from earlier versioned identities to this one.",
    }),
  ),
}).annotate({
  description: "Compiled runtime manifest describing a Lando recipe, its prompts, files, and snapshot.",
});
export type RecipeManifest = typeof RecipeManifest.Type;

/** Author-facing recipe value — what a programmatic `recipe.ts` default-exports. */
export type Recipe = RecipeSource;

/** Context passed to a `recipe.ts` factory. */
export interface RecipeContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** A `recipe.ts` factory — receives a {@link RecipeContext} and returns a {@link Recipe}. */
export type RecipeFactory = (ctx: RecipeContext) => Recipe | Promise<Recipe>;

/** Identity helper pinning a `recipe.ts` default export to the {@link Recipe}/{@link RecipeFactory} shape. */
export const defineRecipe = <const T extends Recipe | RecipeFactory>(value: T): T => value;

/** Registry resolution result — points a recipe id at an underlying git/tarball source. */
export const RecipeRegistryResolution = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("git"),
    url: Schema.String,
    path: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("tarball"),
    url: Schema.String,
    path: Schema.optionalKey(Schema.String),
    checksum: Schema.optionalKey(Schema.String),
  }),
]);
export type RecipeRegistryResolution = typeof RecipeRegistryResolution.Type;

/** Registry response payload for a resolved recipe id. */
export const RecipeRegistryResponse = Schema.Struct({
  id: Schema.optionalKey(RecipeId),
  resolution: RecipeRegistryResolution,
});
export type RecipeRegistryResponse = typeof RecipeRegistryResponse.Type;
