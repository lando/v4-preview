import { RedactionService } from "@lando/redaction/service";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../runtime/invocation-context";

export const PluginCommandDiagnostic = Schema.Struct({
  _tag: Schema.String,
  message: Schema.String,
  remediation: Schema.optionalKey(Schema.String),
  winner: Schema.optionalKey(
    Schema.Struct({
      source: Schema.String,
      pluginName: Schema.optionalKey(Schema.String),
      commandId: Schema.optionalKey(Schema.String),
    }),
  ),
  loser: Schema.optionalKey(
    Schema.Struct({
      source: Schema.String,
      pluginName: Schema.String,
      commandId: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type PluginCommandDiagnostic = typeof PluginCommandDiagnostic.Type;
export const PluginMetadata = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    diagnostics: Schema.optionalKey(Schema.Array(PluginCommandDiagnostic)),
    implementation: Schema.optionalKey(Schema.Literal("discovered")),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), ...PluginCommandDiagnostic.fields }),
]);
export type PluginMetadata = typeof PluginMetadata.Type;
/** A plugin discovery or load failure as a redacted, bounded diagnostic. */
export const diagnostic = Effect.fnUntraced(function* (error: unknown) {
  const service = yield* RedactionService;
  const redactor = yield* service.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
  const tagged = Schema.is(PluginCommandDiagnostic)(error);
  const bounded = (text: string) => escapeDiagnosticText(redactor.redactString(text)).slice(0, 512);
  return {
    _tag: tagged ? error._tag : "PluginLoadError",
    message: escapeDiagnosticText(redactor.redactString(tagged ? error.message : String(error))).slice(
      0,
      2048,
    ),
    ...(tagged && error.remediation !== undefined
      ? { remediation: escapeDiagnosticText(redactor.redactString(error.remediation)).slice(0, 2048) }
      : {}),
    ...(tagged && error.winner !== undefined
      ? {
          winner: {
            source: error.winner.source,
            ...(error.winner.pluginName === undefined
              ? {}
              : { pluginName: bounded(error.winner.pluginName) }),
            ...(error.winner.commandId === undefined ? {} : { commandId: bounded(error.winner.commandId) }),
          },
        }
      : {}),
    ...(tagged && error.loser !== undefined
      ? {
          loser: {
            source: error.loser.source,
            pluginName: bounded(error.loser.pluginName),
            ...(error.loser.commandId === undefined ? {} : { commandId: bounded(error.loser.commandId) }),
          },
        }
      : {}),
  };
});
