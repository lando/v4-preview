import { Schema } from "effect";

// Metadata retained after source composition. Inheritance placement fields
// belong to the future authoring schema and are consumed before this stage.
const stepMetadata = {
  id: Schema.optionalKey(Schema.String.annotate({ description: "Optional step identifier." })),
  when: Schema.optionalKey(
    Schema.String.annotate({ description: "Optional authored condition expression." }),
  ),
  group: Schema.optionalKey(Schema.String.annotate({ description: "Optional step group." })),
};

/** Composed file-set step before directory defaults and merge assignment. */
export const ComposedTemplateFileStep = Schema.Struct({
  ...stepMetadata,
  files: Schema.Struct({
    directory: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Directory within the template; defaults to files when omitted.",
      }),
    ),
  }).annotate({ description: "File set to write." }),
}).annotate({
  identifier: "ComposedTemplateFileStep",
  description:
    "File-set step after template source composition, before defaults; excludes inheritance placement metadata.",
});
export type ComposedTemplateFileStep = typeof ComposedTemplateFileStep.Type;

/** Composed message step; its text is an unevaluated authored expression. */
export const ComposedTemplateMessageStep = Schema.Struct({
  ...stepMetadata,
  message: Schema.String.annotate({ description: "Authored message expression text." }),
}).annotate({
  identifier: "ComposedTemplateMessageStep",
  description: "Message step after template source composition; excludes inheritance placement metadata.",
});
export type ComposedTemplateMessageStep = typeof ComposedTemplateMessageStep.Type;
