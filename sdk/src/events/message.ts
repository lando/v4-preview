import { type DateTime, Record, Schema } from "effect";

import type { LandoCommandWarning } from "../schema/command-warning-codes.ts";
import { ValidationIssue } from "../schema/validation-issue-schema.ts";
import { Timestamp } from "./_shared.ts";

export const MessageInfoEvent = Schema.TaggedStruct("message.info", {
  body: Schema.String,
  timestamp: Timestamp,
}).annotate({
  description: "Informational message for presentation to the user, containing a body and timestamp.",
});
export type MessageInfoEvent = typeof MessageInfoEvent.Type;

export const MessageWarnEvent = Schema.TaggedStruct("message.warn", {
  body: Schema.String,
  code: Schema.optional(Schema.String).annotate({
    description: "Stable warning code. A warning without one is reported to machines as LANDO_MESSAGE_WARN.",
  }),
  remediation: Schema.optional(Schema.String).annotate({
    description: "What to do about the warning. Renderers print it after the body.",
  }),
  context: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "String metadata that identifies the warning's source and affected input.",
  }),
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)).annotate({
    description: "Structured validation issues associated with the warning.",
  }),
  timestamp: Timestamp,
}).annotate({
  description:
    "Warning message for presentation and machine-readable reporting, with optional stable code, remediation text and string context.",
});
export type MessageWarnEvent = typeof MessageWarnEvent.Type;

/** Lando publishers pass a checked warning; plugins with their own codes use MessageWarnEvent.make. */
export const commandWarningEvent = (
  warning: LandoCommandWarning,
  timestamp: DateTime.Utc,
): MessageWarnEvent => {
  const context: Readonly<Record<string, string | undefined>> | undefined = warning.context;
  return MessageWarnEvent.make({
    body: warning.message,
    code: warning.code,
    ...(warning.remediation === undefined ? {} : { remediation: warning.remediation }),
    ...(context === undefined ? {} : { context: Record.filter(context, (value) => value !== undefined) }),
    ...(warning.issues === undefined ? {} : { issues: warning.issues }),
    timestamp,
  });
};

export const MessageErrorEvent = Schema.TaggedStruct("message.error", {
  body: Schema.String,
  remediation: Schema.optional(Schema.String),
  timestamp: Timestamp,
}).annotate({
  description:
    "Error message for presentation to the user, with an optional remediation suggestion and timestamp.",
});
export type MessageErrorEvent = typeof MessageErrorEvent.Type;
