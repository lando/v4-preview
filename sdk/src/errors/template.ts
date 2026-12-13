import { Schema } from "effect";

export class TemplateRequirementError extends Schema.TaggedError<TemplateRequirementError>()(
  "TemplateRequirementError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
