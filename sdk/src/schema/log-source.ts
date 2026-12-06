import { posix } from "node:path";
import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";

import { withDefaultKey } from "./default-key.ts";
import { AbsolutePath } from "./primitives.ts";

/**
 * The implicit source id backing every service's native engine log stream.
 * It is never declared explicitly; a declared source using it is rejected.
 */
export const RESERVED_LOG_SOURCE_ID = "console";

/**
 * Branded id for a declared log source, unique within a service. The implicit
 * `console` source is reserved and cannot be used by a declared source, so the
 * brand rejects it (and empty ids) at decode time.
 */
export const LogSourceId = Schema.String.annotate({
  description:
    "Unique log source id within the service; `console` is reserved for the implicit engine stream and empty ids are rejected.",
})
  .pipe(
    Schema.check(
      Schema.makeFilter((id) => id.length > 0, {
        message: "A log source id must not be empty.",
      }),
    ),
    Schema.check(
      Schema.makeFilter((id) => id !== RESERVED_LOG_SOURCE_ID, {
        message: "`console` is a reserved log source id and cannot be declared.",
      }),
    ),
    Schema.brand("LogSourceId"),
  )
  .annotate({
    description:
      "Identifier of a declared log source within a service. Empty ids and the reserved console source id are not accepted.",
  });
export type LogSourceId = typeof LogSourceId.Type;

/** Render/exit classification of a source's lines (not container provenance). */
export const LogSourceStream = Schema.Literals(["stdout", "stderr"]).annotate({
  description:
    "Output classification for a log source, used for rendering and exit status rather than describing its container provenance.",
});
export type LogSourceStream = typeof LogSourceStream.Type;

/** Collection strategy: build-time file redirect, runtime file follower, or native pipe alias. */
export const LogSourceStrategy = Schema.Literals(["redirect", "follow", "console"]).annotate({
  description: "How a log source is collected: file redirect, file follower, or native console alias.",
});
export type LogSourceStrategy = typeof LogSourceStrategy.Type;

/**
 * A declared log source — a statement that a service also produces logs at an
 * in-container file path, plus how Lando should surface them.
 */
const FileLogSource = Schema.Struct({
  /** Unique within the service; `console` is reserved. */
  id: LogSourceId.annotate({
    description: "Unique source id within the service; `console` is reserved for the implicit engine stream.",
  }),
  /** Human-facing label, e.g. "apache error log". */
  label: Schema.optionalKey(Schema.String).annotate({
    description: "Human-readable label shown when presenting this log source.",
  }),
  /** Single in-container file (no globs). */
  path: AbsolutePath.annotate({
    description: "Single absolute in-container file path for this log source; globs are not supported.",
  }),
  /** Render/exit classification of this source's lines. */
  stream: LogSourceStream.annotate({
    description: "Render and exit classification for this source's lines.",
  }),
  /** How the source is reified: build-time redirect, or a runtime follower. */
  strategy: Schema.Literals(["redirect", "follow"]).annotate({
    description: "How Lando reifies the declared source: build-time redirect or runtime follower.",
  }),
  /** When true, an unavailable source fails planning instead of degrading. */
  required: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description: "Whether an unavailable source fails planning instead of degrading.",
    }),
  ),
  /** When true, lines carry parseable leading timestamps, enabling `--since`. */
  timestamps: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description: "Whether lines carry parseable leading timestamps so `--since` filtering can apply.",
    }),
  ),
});
/** Runtime sources include real files and pathless native console aliases. */
export const LogSource = Schema.Union([
  FileLogSource,
  Schema.Struct({
    id: FileLogSource.fields.id,
    label: FileLogSource.fields.label,
    stream: LogSourceStream.annotate({ description: "Native daemon pipe selected by this alias." }),
    strategy: Schema.Literal("console").annotate({
      description: "A pathless alias for native console logs.",
    }),
    path: Schema.optionalKey(Schema.Never),
    required: Schema.optionalKey(Schema.Never),
    timestamps: Schema.optionalKey(Schema.Never),
  }),
]).annotate({
  description:
    "Resolved service log source, either a single in-container file with a collection strategy or a pathless native console alias.",
});
export type LogSource = typeof LogSource.Type;

/** The Landofile-facing input shape for a user-declared source. */
const LogSourceInputFields = Schema.Struct({
  /** Single in-container file path (required). */
  path: AbsolutePath.annotate({
    description: "Single absolute in-container file path declared under `services.<name>.logs`.",
  }),
  /** Human-facing label. */
  label: Schema.optionalKey(Schema.String).annotate({
    description: "Optional human-readable label for this Landofile log source.",
  }),
  /** Render/exit classification; defaults to stderr. */
  stream: LogSourceStream.pipe(
    withDefaultKey("stderr", {
      description: "Render and exit classification for this source's lines; defaults to stderr.",
    }),
  ),
  /** Source id; defaults to the path basename. */
  id: Schema.optionalKey(
    LogSourceId.annotate({
      description: "Optional source id; defaults to the path basename when omitted.",
    }),
  ),
  timestamps: Schema.Boolean.pipe(
    withDefaultKey(false, {
      description:
        "Whether lines carry parseable leading timestamps so `--since` filtering can apply; defaults to false.",
    }),
  ),
}).annotate({
  identifier: "LogSourceInput",
  expected: "a log source object with an absolute path",
  message: "Expected a log source object with an absolute path",
  description:
    "Declared in-container log file under services.<name>.logs; strategy is follow and required is false after decode.",
});

/**
 * `LogSourceInput` is the Landofile-facing shape (`services.<name>.logs:`).
 * Decoding yields a full {@link LogSource}: user-declared sources always resolve
 * to `strategy: "follow"` (Lando does not own a user's arbitrary image build)
 * and `required: false`; timestamps default to false and the id to the path basename.
 */
export const LogSourceInput = LogSourceInputFields.pipe(
  Schema.decodeTo(
    FileLogSource,
    SchemaTransformation.transformEffect<typeof FileLogSource.Encoded, typeof LogSourceInputFields.Type>({
      decode: (input) =>
        Effect.succeed({
          id: input.id ?? posix.basename(input.path),
          ...(input.label === undefined ? {} : { label: input.label }),
          path: input.path,
          stream: input.stream,
          strategy: "follow" as const,
          required: false,
          timestamps: input.timestamps,
        }),
      encode: (source: typeof FileLogSource.Encoded) => {
        if (source.strategy !== "follow" || source.required !== false) {
          return Effect.fail(
            new SchemaIssue.InvalidValue(
              {
                message: "Landofile log source input can only encode follow sources with required=false.",
              },
              source,
            ),
          );
        }

        return Effect.succeed({
          path: AbsolutePath.make(source.path),
          ...(source.label === undefined ? {} : { label: source.label }),
          stream: source.stream,
          id: LogSourceId.make(source.id),
          timestamps: source.timestamps ?? false,
        });
      },
    }),
  ),
).annotate({
  description:
    "Declared in-container log file under services.<name>.logs; strategy is follow and required is false after decode.",
});
export type LogSourceInput = typeof LogSourceInput.Type;
