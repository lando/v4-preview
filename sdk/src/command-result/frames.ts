import { type CommandResultEnvelope, StreamFrame } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { internalErrorRemediation } from "./diagnostic.ts";
import { eventFramePolicy, resultFramePolicy, streamFramePolicy } from "./output-policies.ts";
import { canonicalRedactedValue } from "./redacted-json.ts";
import { type StructuralRedactionNode, structuralRedaction } from "./structural-redaction.ts";

export interface EncodeStreamEventFrameOptions {
  readonly event: string;
  readonly payload: unknown;
  readonly redactor: Redactor;
  /**
   * The schema the payload was published with. Real lifecycle events pass the
   * event schema so literal discriminants and declared keys survive redaction;
   * custom payloads leave it out and keep ordinary redaction.
   */
  readonly payloadSchema?: Schema.Top;
}

export interface EncodeStreamChunkFrameOptions {
  readonly chunk: string;
  readonly service?: string;
  readonly source?: string;
  readonly redactor: Redactor;
}

export const identityRedactor: Redactor = {
  redactString: (text) => text,
  redactPrefix: (text) => ({ text, open: undefined }),
  redactValue: (value) => value,
};

const wireFrame = Schema.toEncoded(StreamFrame);

/** The fixed event a stream ends with when its terminal frame cannot be serialized. */
const RESULT_ENCODE_ERROR_EVENT = "stream-result-encode-error";
/** The fixed event one frame becomes when it cannot be encoded; the stream continues after it. */
const FRAME_ENCODE_ERROR_EVENT = "stream-frame-encode-error";

/**
 * One encode failure and the fixed event that reports it. The event name and the diagnostic's
 * tag are literals, so redaction can never rewrite the name a reader looks for, while the
 * diagnostic text is still masked.
 */
const encodeFailure = (event: string, tag: string, message: string) => ({
  event,
  tag,
  message,
  policy: structuralRedaction(
    Schema.Struct({
      _tag: Schema.Literal("event"),
      event: Schema.Literal(event),
      payload: Schema.Struct({
        _tag: Schema.Literal(tag),
        message: Schema.String,
        remediation: Schema.String,
      }),
    }),
  ),
});

const FRAME_ENCODE_FAILURE = encodeFailure(
  FRAME_ENCODE_ERROR_EVENT,
  "StreamFrameEncodeError",
  "Failed to encode stream frame.",
);

/** A terminal result frame that could not be serialized; no frame follows it. */
const RESULT_ENCODE_FAILURE = encodeFailure(
  RESULT_ENCODE_ERROR_EVENT,
  "StreamResultEncodeError",
  "Failed to encode the terminal result frame.",
);

type EncodeFailure = ReturnType<typeof encodeFailure>;

const projectFrame = (
  frame: typeof StreamFrame.Encoded,
  redactor: Pick<Redactor, "redactString" | "redactKnown">,
  failure: EncodeFailure,
  policy: StructuralRedactionNode = streamFramePolicy,
): Effect.Effect<typeof StreamFrame.Encoded> =>
  Effect.try({
    // Frame policies preserve the discriminant and declared fields of the encoded frame.
    try: () =>
      canonicalRedactedValue(
        Schema.encodeSync(wireFrame)(frame),
        redactor,
        policy,
      ) as typeof StreamFrame.Encoded,
    catch: (error) => error,
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(
        canonicalRedactedValue(
          {
            _tag: "event",
            event: failure.event,
            payload: {
              _tag: failure.tag,
              message: failure.message,
              remediation: internalErrorRemediation,
            },
          },
          redactor,
          failure.policy,
        ) as typeof StreamFrame.Encoded,
      ),
    ),
  );

export const projectStreamFrame = (
  frame: typeof StreamFrame.Encoded,
  redactor: Redactor,
  policy?: StructuralRedactionNode,
) =>
  projectFrame(
    frame,
    // Event frames are not caller results, even when they reuse a result schema.
    { redactString: (text) => redactor.redactString(text) },
    FRAME_ENCODE_FAILURE,
    policy,
  );

/**
 * Projects the terminal result frame. Its failure reports the stream-ending event, so a reader can
 * tell it apart from one frame that could not be encoded and was followed by more frames.
 */
export const projectStreamResultFrame = (
  envelope: typeof CommandResultEnvelope.Encoded,
  redactor: Redactor,
  resultSchema: Schema.Top,
): Effect.Effect<typeof StreamFrame.Encoded> =>
  projectFrame(
    { _tag: "result", envelope },
    redactor,
    RESULT_ENCODE_FAILURE,
    resultFramePolicy(resultSchema),
  );

const encodeStreamFrame = (
  frame: typeof StreamFrame.Encoded,
  redactor: Redactor,
  policy?: StructuralRedactionNode,
) => projectStreamFrame(frame, redactor, policy).pipe(Effect.map((model) => JSON.stringify(model)));

export const encodeStreamEventFrame = (
  options: EncodeStreamEventFrameOptions,
): Effect.Effect<string, never> =>
  encodeStreamFrame(
    { _tag: "event", event: options.event, payload: options.payload },
    options.redactor,
    options.payloadSchema === undefined ? undefined : eventFramePolicy(options.event, options.payloadSchema),
  );

const encodeStreamChunkFrame = (
  tag: "stdout" | "stderr",
  options: EncodeStreamChunkFrameOptions,
): Effect.Effect<string, never> =>
  encodeStreamFrame(
    {
      _tag: tag,
      chunk: options.redactor.redactString(options.chunk),
      ...(options.service === undefined ? {} : { service: options.redactor.redactString(options.service) }),
      ...(options.source === undefined ? {} : { source: options.redactor.redactString(options.source) }),
    },
    identityRedactor,
  );

export const encodeStreamStdoutFrame = (
  options: EncodeStreamChunkFrameOptions,
): Effect.Effect<string, never> => encodeStreamChunkFrame("stdout", options);

export const encodeStreamStderrFrame = (
  options: EncodeStreamChunkFrameOptions,
): Effect.Effect<string, never> => encodeStreamChunkFrame("stderr", options);
