import { buildCommandResultEnvelope, structuralRedaction, taggedErrorJson } from "@lando/sdk/command-result";
import { McpToolInputError, McpToolNotAllowedError, McpTransportError } from "@lando/sdk/errors";
import { CommandResultEnvelope, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import * as McpSchema from "effect/ai/McpSchema";
import { redactBoundedJsonValue, stringifyBoundedJson } from "./bounded-json";
import type { McpDispatchError, McpDispatchResult } from "./dispatch";
import { compactOutputSchema } from "./output-schema";
import type { McpToolPublication } from "./session-catalog";
import { TOOL_NOTICE_BYTES } from "./stdio-limits";

export interface McpToolNotice extends McpToolPublication {
  readonly appPath: string;
}

// Only the closed MCP dispatch-error union makes its `_tag` public: the tag is a
// schema literal, so it cannot carry user data. A generic tagged error keeps
// ordinary free-text redaction.
const dispatchErrorPolicy = structuralRedaction(
  Schema.Union([McpToolNotAllowedError, McpToolInputError, McpTransportError]),
);

const noticeContent = (notice: McpToolNotice | undefined, redactor: Redactor) => {
  if (notice === undefined || notice.added.length + notice.changed.length === 0) return [];
  const total = notice.added.length + notice.changed.length;
  const heading =
    Buffer.byteLength(notice.appPath, "utf8") <= TOOL_NOTICE_BYTES / 8
      ? `Lando advertised tools for app at ${notice.appPath}.`
      : "Lando advertised tools.";
  const fittingBlock = (count: number) => {
    const added = notice.added.slice(0, count);
    const changed = notice.changed.slice(0, Math.max(0, count - notice.added.length));
    const remaining = total - count;
    const summary = [
      heading,
      ...(added.length ? [`Added tools: ${added.join(", ")}.`] : []),
      ...(changed.length ? [`Updated tool contracts: ${changed.join(", ")}.`] : []),
      ...(remaining ? [`${remaining} more tools not shown.`] : []),
      "Request tools/list to read the updated contracts.",
    ].join(" ");
    const item = { type: "text" as const, text: redactor.redactString(summary) };
    return Buffer.byteLength(JSON.stringify(item)) + 1 <= TOOL_NOTICE_BYTES ? item : undefined;
  };
  const full = fittingBlock(total);
  if (full !== undefined) return [full];

  let best = {
    type: "text" as const,
    text: `${total} more tools not shown. Request tools/list to read the updated contracts.`,
  };
  let low = 0;
  let high = total - 1;
  // Sizes need not be monotonic after redaction. Keep the checked block, not an inferred fit.
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const item = fittingBlock(count);
    if (item === undefined) high = count - 1;
    else {
      best = item;
      low = count + 1;
    }
  }
  return [best];
};

export const toolOutputSchema = (resultSchema: Schema.Codec<unknown, unknown>): Schema.JsonObject =>
  Schema.decodeUnknownSync(Schema.JsonObject)(
    compactOutputSchema(
      Schema.decodeUnknownSync(Schema.JsonObject)(
        getJsonSchemaWithDeprecations(
          Schema.Struct({
            ...CommandResultEnvelope.fields,
            result: Schema.optionalKey(resultSchema),
          }),
        ),
      ),
    ),
  );

export const rejectionResult = Effect.fnUntraced(function* (
  error: McpDispatchError,
  context: { readonly toolId: string; readonly redactor: Redactor; readonly notice?: McpToolNotice },
) {
  const { redactor } = context;
  const data = taggedErrorJson(error);
  const fields = yield* Effect.forEach(
    Object.entries(data),
    Effect.fnUntraced(function* ([key, value]) {
      const child = dispatchErrorPolicy.child(key, data);
      const redacted = yield* redactBoundedJsonValue(value, redactor, "MCP tool failure", child);
      return [key, redacted] as const;
    }),
  );
  const encoded = yield* buildCommandResultEnvelope({
    command: context.toolId,
    resultSchema: Schema.Unknown,
    outcome: { _tag: "failure", error: Object.fromEntries(fields), additionalErrors: [] },
    redactor,
  });
  const text = yield* stringifyBoundedJson(encoded, "MCP tool failure");
  const envelope = Schema.decodeUnknownSync(Schema.JsonObject)(JSON.parse(text));
  return new McpSchema.CallToolResult({
    content: [{ type: "text", text }, ...noticeContent(context.notice, redactor)],
    structuredContent: envelope,
    isError: true,
  });
});

export const commandResult = (
  result: McpDispatchResult,
  context: { readonly redactor: Redactor; readonly notice?: McpToolNotice },
): Effect.Effect<McpSchema.CallToolResult> =>
  Effect.succeed(
    new McpSchema.CallToolResult({
      content: [{ type: "text", text: result.text }, ...noticeContent(context.notice, context.redactor)],
      structuredContent: result.envelope,
      isError: !result.ok,
    }),
  );
