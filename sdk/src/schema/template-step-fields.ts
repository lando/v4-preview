import { Schema } from "effect";

// Fields common to authored standalone steps and composed declarations.
const stepMetadata = {
  id: Schema.optionalKey(Schema.String.annotate({ description: "Optional step identifier." })),
  when: Schema.optionalKey(
    Schema.String.annotate({ description: "Optional authored condition expression." }),
  ),
  group: Schema.optionalKey(Schema.String.annotate({ description: "Optional step group." })),
};

export const templateFileStepFields = {
  ...stepMetadata,
  files: Schema.Struct({
    directory: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Directory within the template; defaults to files when omitted.",
      }),
    ),
  }).annotate({ description: "File set to write." }),
};

export const templateMessageStepFields = {
  ...stepMetadata,
  message: Schema.String.annotate({ description: "Authored message expression text." }),
};
