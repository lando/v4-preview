import type { CommandWarningsShape } from "@lando/engine/services/command-warnings";
import {
  type CommandResultOutcome,
  buildCommandResultEnvelope,
  commandResultEnvelopePolicy,
  mapFailures,
} from "@lando/sdk/command-result";
import { McpToolNotAllowedError, McpTransportError } from "@lando/sdk/errors";
import { CommandOutput, CommandResultEnvelope, CommandWarning, type DeprecationUse } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Predicate, Schema } from "effect";

import { redactBoundedJsonValue } from "./bounded-json";
import { fitEnvelope } from "./fit-envelope";
import type { OutputCapture } from "./output-capture";

/** The allowlist rejection for `toolId`, naming the session's effective allowlist and its source. */
export const mcpToolNotAllowedError = (
  toolId: string,
  allowlist: { readonly effective: ReadonlySet<string>; readonly allowlistSource: string },
): McpToolNotAllowedError =>
  new McpToolNotAllowedError({
    message: `Tool ${toolId} is not in the effective MCP allowlist.`,
    toolId,
    effectiveAllowlist: [...allowlist.effective].sort((a, b) => a.localeCompare(b)),
    source: allowlist.allowlistSource,
    remediation: `Add ${toolId} to \`mcp.allow\` (or --allow) to expose it as an MCP tool.`,
  });

export const envelopeTag = (envelope: unknown): string | undefined => {
  if (!Predicate.isObject(envelope)) return undefined;
  const error = envelope.error;
  if (!Predicate.isObject(error)) return undefined;
  const tag = error._tag;
  return typeof tag === "string" ? tag : undefined;
};

/** Deprecation timestamps are instants in the model and ISO strings on the wire. */
const envelopeWire = (envelope: CommandResultEnvelope) =>
  Schema.encodeEffect(CommandResultEnvelope)(envelope).pipe(
    mapFailures(
      () =>
        new McpTransportError({
          message: "MCP command envelope could not be encoded.",
          remediation: "Return a schema-valid command result.",
        }),
    ),
  );

const isProjectedEnvelope = Schema.is(
  Schema.Struct({
    ok: Schema.Boolean,
    warnings: Schema.Array(CommandWarning),
    output: CommandOutput,
  }),
);

export const encodeCallResult = Effect.fnUntraced(function* (
  command: string,
  outcome: CommandResultOutcome,
  output: {
    readonly resultSchema: Schema.Codec<unknown, unknown>;
    readonly warnings: CommandWarningsShape;
    readonly redactor: Redactor;
    readonly capture: OutputCapture;
    readonly deprecations: ReadonlyArray<DeprecationUse>;
  },
) {
  const encoded = yield* envelopeWire(
    yield* buildCommandResultEnvelope({
      command,
      resultSchema: output.resultSchema,
      outcome,
      redactor: output.redactor,
      warnings: yield* output.warnings.list,
      deprecations: output.deprecations,
    }),
  );
  const safeEnvelope = yield* redactBoundedJsonValue(
    { ...encoded, output: output.capture.snapshot(output.redactor) },
    output.redactor,
    "MCP tool result",
    commandResultEnvelopePolicy(output.resultSchema),
    encoded.warnings,
  );
  if (!isProjectedEnvelope(safeEnvelope))
    return yield* Effect.fail(
      new McpTransportError({
        message: "MCP command encoding did not produce an object envelope.",
        remediation: "Return a schema-valid command result.",
      }),
    );
  const omitted = yield* output.warnings.omitted;
  const envelope = yield* Effect.try({
    try: () => fitEnvelope(safeEnvelope, omitted),
    catch: (cause) =>
      cause instanceof McpTransportError
        ? cause
        : new McpTransportError({
            message: "MCP final output could not be bounded safely.",
            remediation: "Return schema-valid bounded command data.",
          }),
  });
  return { envelope, ok: envelope.ok, text: JSON.stringify(envelope) };
});
