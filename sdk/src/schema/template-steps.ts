import { Schema } from "effect";

// Ordinary authored step fields. Inheritance positioning is handled by the
// enclosing source composition schema, before these declarations are compiled.
const stepMetadata = {
  id: Schema.optionalKey(Schema.String.annotate({ description: "Optional step identifier." })),
  when: Schema.optionalKey(
    Schema.String.annotate({ description: "Optional authored condition expression." }),
  ),
  group: Schema.optionalKey(Schema.String.annotate({ description: "Optional step group." })),
};

/** Ordinary file-set step; the enclosing manifest assigns merges to it. */
export const TemplateFileStepDeclaration = Schema.Struct({
  ...stepMetadata,
  files: Schema.Struct({
    directory: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Directory within the template; defaults to files when omitted.",
      }),
    ),
  }).annotate({ description: "File set to write." }),
}).annotate({
  identifier: "TemplateFileStepDeclaration",
  description: "Ordinary template file-set declaration with optional common step metadata.",
});
export type TemplateFileStepDeclaration = typeof TemplateFileStepDeclaration.Type;

/** Ordinary message step; its text is an unevaluated authored expression. */
export const TemplateMessageStepDeclaration = Schema.Struct({
  ...stepMetadata,
  message: Schema.String.annotate({ description: "Authored message expression text." }),
}).annotate({
  identifier: "TemplateMessageStepDeclaration",
  description: "Ordinary template message declaration with optional common step metadata.",
});
export type TemplateMessageStepDeclaration = typeof TemplateMessageStepDeclaration.Type;
