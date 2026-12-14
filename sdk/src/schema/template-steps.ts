import { Schema } from "effect";
import { templateFileStepFields, templateMessageStepFields } from "./template-step-fields.ts";

/** Composed file-set step before directory defaults and merge assignment. */
export const ComposedTemplateFileStep = Schema.Struct(templateFileStepFields).annotate({
  identifier: "ComposedTemplateFileStep",
  description:
    "File-set step after template source composition, before defaults; excludes inheritance placement metadata.",
});
export type ComposedTemplateFileStep = typeof ComposedTemplateFileStep.Type;

/** Composed message step; its text is an unevaluated authored expression. */
export const ComposedTemplateMessageStep = Schema.Struct(templateMessageStepFields).annotate({
  identifier: "ComposedTemplateMessageStep",
  description: "Message step after template source composition; excludes inheritance placement metadata.",
});
export type ComposedTemplateMessageStep = typeof ComposedTemplateMessageStep.Type;
