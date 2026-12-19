import { Schema } from "effect";

export class TemplateConsentRequiredError extends Schema.TaggedError<TemplateConsentRequiredError>()(
  "TemplateConsentRequiredError",
  {
    message: Schema.String,
    reason: Schema.String,
    trustReasons: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}
