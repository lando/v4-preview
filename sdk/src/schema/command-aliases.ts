import { Schema } from "effect";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";

// ============================================================================
// Command aliases: top-level alias policy shared by global config and the Landofile
// ============================================================================

export const CommandAliasesShape = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether top-level command aliases are enabled. Defaults to true.",
  }),
  disabled: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Top-level alias tokens to disable; canonical command ids remain callable.",
  }),
  custom: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.annotate({ [SchemaNotCredentialAnnotationId]: true })),
  ).annotate({
    description: "Top-level alias tokens mapped to canonical command ids.",
  }),
}).annotate({ identifier: "CommandAliasesShape", title: "Command Aliases" });
export type CommandAliasesShape = typeof CommandAliasesShape.Type;
