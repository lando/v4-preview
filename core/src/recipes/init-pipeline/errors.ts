import { TaggedErrorJson } from "@lando/sdk/schema";
import { Schema } from "effect";

export class RecipeInitBlockedError extends Schema.TaggedError<RecipeInitBlockedError>()(
  "RecipeInitBlockedError",
  {
    message: Schema.String,
    stage: Schema.Literals(["secret-prompts", "translate", "validate", "encode", "diagnostics"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
export class RecipeInitCommitError extends Schema.TaggedError<RecipeInitCommitError>()(
  "RecipeInitCommitError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    phase: Schema.String,
    reason: Schema.String,
    cause: Schema.optionalKey(TaggedErrorJson),
    transactionId: Schema.optionalKey(Schema.String),
    transactionState: Schema.optionalKey(Schema.String),
  },
) {}
export const blocked = (stage: RecipeInitBlockedError["stage"]) =>
  new RecipeInitBlockedError({
    stage,
    message: `Recipe initialization blocked at ${stage}; no scaffold was written.`,
    remediation: "Correct the recipe inputs, translator, or encoder before retrying initialization.",
  });
