import { Schema } from "effect";
import { DeprecationNotice } from "./deprecation.ts";

// ==== Declarative command metadata, available without evaluating plugin code.

const token = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)*$/u));
const canonicalToken = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$/u));
const alias = Schema.Union([
  token,
  Schema.Struct({ name: token, deprecated: Schema.optionalKey(DeprecationNotice) }),
]);
const commandAlias = Schema.Union([
  canonicalToken,
  Schema.Struct({ name: canonicalToken, deprecated: Schema.optionalKey(DeprecationNotice) }),
]);

const acknowledgement = Schema.Struct({
  acknowledgeWith: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/u)).annotate({
    description: "Flag without which the command deletes and overwrites nothing.",
  }),
});

/**
 * How a command that can delete or overwrite durable state gets its consent. `always` asks before
 * every run, `when-needed` asks once the command has found something to delete or overwrite, and
 * `mcp-only` leaves a disposable target alone on the direct CLI but still asks an MCP client. An
 * acknowledgement is never asked for: without its flag the command changes nothing destructive.
 */
export const DestructivePolicy = Schema.Union([
  Schema.Literals(["always", "when-needed", "mcp-only"]),
  acknowledgement,
]).annotate({
  identifier: "DestructivePolicy",
  description: "How a command that can delete or overwrite durable state gets consent.",
});
export type DestructivePolicy = typeof DestructivePolicy.Type;

export const CommandContribution = Schema.Struct({
  id: canonicalToken
    .check(
      Schema.isPattern(
        /^(?!(?:plugin|global|scratch|meta:plugin|meta:global|apps:scratch|workspace|apps:workspace)(?::|$))/u,
        {
          message:
            "Choose a plugin-owned namespace; plugin, global, scratch, meta:plugin, meta:global, apps:scratch, workspace, and apps:workspace are reserved for Lando.",
        },
      ),
    )
    .annotate({
      description: "Canonical colon-separated command id.",
    }),
  summary: Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(512)).annotate({
    description: "Nonblank bounded command summary, authoritative for help and listings.",
  }),
  hidden: Schema.optionalKey(Schema.Boolean).annotate({ description: "Omit this command from listings." }),
  aliases: Schema.optionalKey(Schema.Array(commandAlias).check(Schema.isUnique())).annotate({
    description: "Additional command tokens, subject to owner precedence.",
  }),
  topLevelAlias: Schema.optionalKey(Schema.Union([Schema.Boolean, alias, Schema.Array(alias)])).annotate({
    description: "Primary invocation alias; true strips the first namespace segment.",
  }),
  mcpAllowed: Schema.optionalKey(Schema.Boolean).annotate({ description: "Eligibility for MCP exposure." }),
  destructive: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.Literal("when-needed"), acknowledgement]),
  ).annotate({
    description:
      "Set to true when the command can delete or overwrite durable state, even conditionally: Lando adds --yes, asks before each run, and marks the command in help and MCP. Use when-needed when the command asks through CommandConfirmation once it knows what it will remove, or acknowledgeWith to name the flag that unlocks the destructive part. False records that the command was reviewed and is not destructive.",
  }),
  deprecated: Schema.optionalKey(DeprecationNotice).annotate({ description: "Command lifecycle notice." }),
}).annotate({ identifier: "CommandContribution", description: "Manifest-owned command descriptor." });
export type CommandContribution = typeof CommandContribution.Type;
