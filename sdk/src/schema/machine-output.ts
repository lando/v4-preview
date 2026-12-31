import { Schema } from "effect";

import { CommandTrace } from "./command-trace.ts";
import { DeprecationUse } from "./deprecation.ts";
import { DuplicateMappingKey } from "./duplicate-mapping-key.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { FailureRole } from "./failure-role.ts";

export { FailureRole } from "./failure-role.ts";

import { ValidationIssue } from "./validation-issue.ts";

/** Command output formats; `json` and `ndjson` are machine-readable, others are human encodings. */
export const CommandResultFormat = Schema.Literals(["text", "json", "table", "yaml", "ndjson"]);
export type CommandResultFormat = typeof CommandResultFormat.Type;

/**
 * How a command delivers its child output. `live` streams it through the invocation's
 * `StreamFrameSink` while the command runs, so the command offers `ndjson` and `json`
 * emits a frame sequence that ends in one `result` frame.
 */
export const CommandStreamingMode = Schema.Literal("live").annotate({
  description: "Live command output: child output streams through the invocation's frame sink as it runs.",
});
export type CommandStreamingMode = typeof CommandStreamingMode.Type;

/** A completed command's semantic verdict, independent of its process status. */
export const CommandCompletion = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true).annotate({ description: "The command completed its intended operation." }),
    exitCode: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Nonnegative shell status, including nonzero findings statuses.",
    }),
  }),
  Schema.Struct({
    ok: Schema.Literal(false).annotate({
      description: "The command did not complete its intended operation.",
    }),
    exitCode: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)).annotate({
      description: "Positive shell status for an unsuccessful completion.",
    }),
  }),
]).annotate({ description: "Canonical semantic completion and shell status for a command." });
export type CommandCompletion = typeof CommandCompletion.Type;

export const CommandOutputChunk = Schema.Struct({
  _tag: Schema.Literals(["stdout", "stderr"]).annotate({ description: "Output channel." }),
  chunk: Schema.String.annotate({ description: "Safely decoded and redacted output text." }),
  service: Schema.optionalKey(Schema.String).annotate({ description: "Originating service, when known." }),
  source: Schema.optionalKey(Schema.String).annotate({ description: "Originating source, when known." }),
}).annotate({ description: "One safe command output chunk with optional provenance." });
export type CommandOutputChunk = typeof CommandOutputChunk.Type;

export const CommandOutput = Schema.Struct({
  chunks: Schema.Array(CommandOutputChunk).annotate({ description: "Ordered retained output tail." }),
  truncated: Schema.Boolean.annotate({
    description: "Whether any output was discarded to respect the budget.",
  }),
}).annotate({ description: "Bounded final command output, independent of progress notifications." });
export type CommandOutput = typeof CommandOutput.Type;

export const CommandWarning = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  remediation: Schema.optionalKey(Schema.String),
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)).annotate({
    description: "Structured validation issues associated with the warning.",
  }),
  context: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "Structured string metadata that identifies the warning source and affected input.",
  }),
});
export type CommandWarning = typeof CommandWarning.Type;

const taggedErrorFields = {
  _tag: Schema.String,
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  service: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: Schema.optionalKey(Schema.String).annotate({
    description: "Structured failure reason when supplied as a string by the source error.",
  }),
  retryAfterMs: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "Server-requested Retry-After wait in milliseconds from an HTTP 429 or 503 response, including when hoisted from a wrapped tagged cause.",
  }),
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)).annotate({
    description: "Structured authored-file problems when the failure carries ValidationIssue values.",
  }),
  duplicateKey: Schema.optionalKey(DuplicateMappingKey).annotate({
    description: "Both keys' positions when a YAML mapping repeats a key.",
  }),
};

// A tagged error's remaining fields are Lando-authored diagnostics, not
// credential bytes. Annotating the rest keeps the ordinary string rules there
// so the secret-named-field rule cannot hide remediation (an unknown command's
// token, a missing secret's id); registered values and patterns still mask.
const errorRestValue = Schema.Unknown.annotate({ [SchemaNotCredentialAnnotationId]: true });

const AdditionalErrorJson = Schema.StructWithRest(
  Schema.Struct({
    ...taggedErrorFields,
    role: FailureRole.annotate({
      description: "Why this additional failure occurred: rollback, cleanup, or a peer step.",
    }),
    additionalErrors: Schema.optionalKey(Schema.Never).annotate({
      description: "Additional failures cannot contain a nested additionalErrors property.",
    }),
  }),
  [Schema.Record(Schema.String, errorRestValue)],
);

export const TaggedErrorJson = Schema.StructWithRest(
  Schema.Struct({
    ...taggedErrorFields,
    additionalErrors: Schema.optionalKey(Schema.NonEmptyArray(AdditionalErrorJson)).annotate({
      description:
        "Ordered additional failures after the primary error, excluding interruptions and nested additionalErrors.",
    }),
  }),
  [Schema.Record(Schema.String, errorRestValue)],
).annotate({
  description: "Additional keys are the failing tagged error's remaining JSON-safe own fields.",
});

/** JSON envelope for `--format json` (and the terminal `result` stream frame). `apiVersion` changes only on breaking envelope edits. */
export const CommandResultEnvelope = Schema.Struct({
  apiVersion: Schema.Literal("v4").annotate({ description: "Machine output envelope schema version." }),
  command: Schema.String.annotate({ description: "Canonical command identifier that produced this result." }),
  ok: Schema.Boolean.annotate({ description: "Whether the command succeeded." }),
  result: Schema.optionalKey(Schema.Unknown).annotate({
    description: "Command-specific structured result payload on success.",
  }),
  output: Schema.optionalKey(CommandOutput).annotate({
    description: "Bounded redacted command output tail.",
  }),
  error: Schema.optionalKey(TaggedErrorJson).annotate({
    description: "Structured tagged error payload when ok is false.",
  }),
  warnings: Schema.Array(CommandWarning).annotate({
    description: "Non-fatal structured warnings emitted during execution.",
  }),
  deprecations: Schema.Array(DeprecationUse).annotate({
    description: "Deprecated surfaces observed during execution.",
  }),
  trace: Schema.optionalKey(CommandTrace).annotate({
    description: "Optional command-invocation timing tree when tracing is enabled.",
  }),
}).annotate({
  description: "Versioned machine-output envelope returned by `--format=json` and streaming result frames.",
});
export type CommandResultEnvelope = typeof CommandResultEnvelope.Type;

/** One NDJSON stream frame (`stdout` / `stderr` / `event`, then a single terminal `result`). */
export const StreamFrame = Schema.Union([
  Schema.TaggedStruct("stdout", {
    chunk: Schema.String,
    service: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("stderr", {
    chunk: Schema.String,
    service: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("event", { event: Schema.String, payload: Schema.Unknown }),
  Schema.TaggedStruct("result", { envelope: CommandResultEnvelope }),
]).annotate({
  description: "One newline-delimited JSON frame emitted by streaming CLI commands.",
});
export type StreamFrame = typeof StreamFrame.Type;

/** Schema type a streaming command declares for its per-line `StreamFrame`s. */
export type StreamFrameSchema = typeof StreamFrame;
