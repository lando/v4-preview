import { Schema } from "effect";

/**
 * The single tagged error raised by `ManagedFileService`.
 *
 * `reason` discriminates the failure: `conflict` identifies a protected
 * in-place user edit, `path` covers realpath-containment failures, `format`
 * covers unsupported codecs, `decode` covers invalid existing content, and
 * `io` covers filesystem and permission failures. Payloads are redacted
 * before reaching events, logs, transcripts, or JSON output.
 */
export class ManagedFileError extends Schema.TaggedError<ManagedFileError>()("ManagedFileError", {
  reason: Schema.Literals(["io", "decode", "conflict", "path", "format"]),
  operation: Schema.Literals(["plan", "apply", "remove"]),
  path: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Unknown),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {
  // Every caller (app:config, agent skills, translate refresh, dotenv) reaches the
  // CLI through the same envelope, so the human line is owned here instead of the
  // diagnostic fallback. It names no file content and only adds the recorded path.
  override readonly message: string = (() => {
    const summary = ((): string => {
      switch (this.reason) {
        case "conflict":
          return "A file Lando manages has changes Lando cannot reconcile.";
        case "path":
          return "A file Lando manages is outside the allowed directory or behind a link.";
        case "decode":
          return "A file Lando manages could not be read as text.";
        case "format":
          return "Lando cannot write this file format.";
        case "io":
          return "Lando could not read or write a file it manages.";
        default: {
          const exhaustive: never = this.reason;
          return exhaustive;
        }
      }
    })();
    return this.path === undefined ? summary : `${summary} (${this.path})`;
  })();
}
