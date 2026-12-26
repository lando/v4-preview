import { Schema } from "effect";
import { ValidationIssue } from "./validation-issue-schema.ts";

// ==== Effective service feature validation claims
export const ServiceFeatureValidationResult = Schema.Struct({
  handledServiceFields: Schema.Array(
    Schema.Literals([
      "webroot",
      "consolePort",
      "uploadDirs",
      "bucket",
      "creds",
      "ini",
      "cnf",
      "conf",
      "extensions",
      "xhprof",
      "allowOverride",
      "framework",
      "configFiles.server",
      "configFiles.dir",
      "configFiles.php",
    ]),
  ).annotate({
    description: "Effective service fields this feature validates and actually represents in its intent.",
  }),
  warnings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        reason: ValidationIssue.fields.reason,
        path: ValidationIssue.fields.path.annotate({
          description:
            "Location relative to the service's own configuration, such as `ini`, `post_max_size`.",
        }),
        message: ValidationIssue.fields.message,
        suggestion: Schema.String.annotate({ description: "What the author should change." }),
      }),
    ),
  ).annotate({
    description:
      "Advice about valid configuration. Config lint reports each entry as a `service.settings` warning; planning ignores it.",
  }),
}).annotate({
  identifier: "ServiceFeatureValidationResult",
  description:
    "Successful effective feature validation claims and lint warnings; errors use ServiceFeatureError only.",
  examples: [
    { handledServiceFields: [] },
    { handledServiceFields: ["webroot"] },
    {
      handledServiceFields: ["ini"],
      warnings: [
        {
          path: ["ini", "post_max_size"],
          message: "post_max_size is 64M, below upload_max_filesize at 100M.",
          suggestion: "Set post_max_size above 100M.",
        },
      ],
    },
  ],
});
export type ServiceFeatureValidationResult = typeof ServiceFeatureValidationResult.Type;
