import { Schema } from "effect";
import { AgentSkillsResultSchema } from "./agent-skills.ts";

export const RecipeInitPreviewSchema = Schema.Struct({
  landofile: Schema.String,
  outputs: Schema.Array(
    Schema.Struct({
      destination: Schema.String,
      mode: Schema.Number,
      digest: Schema.String,
      bytes: Schema.Number,
    }),
  ),
  messages: Schema.Array(Schema.String),
  conflicts: Schema.Array(Schema.String),
  skippedScaffold: Schema.Array(Schema.String),
});
export const RecipeReadinessFields = {
  initializable: Schema.Literal(true),
  readiness: Schema.Literals(["requires-input", "ready", "conflict"]).annotate({
    description: "Preparation only; the generated Landofile is not linted here.",
  }),
  conflicts: Schema.Array(Schema.String).annotate({
    description: "Existing files that block init.",
  }),
  missingAnswers: Schema.Array(Schema.String),
  historyEligible: Schema.Boolean,
  preview: Schema.optionalKey(RecipeInitPreviewSchema),
};
export const InitAppResultSchema = Schema.Struct({
  appName: Schema.String,
  directory: Schema.String,
  answers: Schema.Record(Schema.String, Schema.Unknown),
  messages: Schema.Array(Schema.String),
  skippedScaffold: Schema.Array(Schema.String),
  preview: RecipeInitPreviewSchema,
  receipt: Schema.Struct({
    id: Schema.String,
    written: Schema.Array(Schema.String),
    removed: Schema.Array(Schema.String),
    backups: Schema.Array(Schema.String),
    created: Schema.Array(Schema.Struct({ path: Schema.String, digest: Schema.String, mode: Schema.Number })),
  }),
  agentSkills: Schema.optionalKey(AgentSkillsResultSchema),
});
