import { Schema } from "effect";
import { StateStoreError } from "./state-store.ts";

/**
 * The single tagged error raised by `ManagedFileService`.
 *
 * `reason` discriminates the failure: `conflict` identifies a protected
 * in-place user edit, `path` covers realpath-containment failures, `format`
 * covers unsupported codecs or deferred `keys`-mode merges, `decode` covers
 * invalid existing structured content, and `io` covers filesystem, permission,
 * and ledger access failures. Payloads are redacted before reaching events,
 * logs, transcripts, or JSON output.
 */
export class ManagedFileError extends Schema.TaggedError<ManagedFileError>()("ManagedFileError", {
  reason: Schema.Literals(["io", "decode", "conflict", "path", "format"]),
  operation: Schema.Literals(["plan", "apply", "remove", "status", "adopt", "release"]),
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

/**
 * The single tagged error raised by the multi-file transaction coordinator and
 * by the transaction guard consulted before native file loading and `start`.
 *
 * `reason` discriminates the failure: `blocked` identifies a transaction whose
 * recovery preflight found a conflicting on-disk state and which now requires
 * manual resolution, `conflict` covers a concurrent edit detected against the
 * recorded before/after plan, `path` covers containment, symlink, and link-count
 * rejections, `journal` covers an unreadable or out-of-order recovery record,
 * `lock` covers cooperative canonical-root lock contention, `checkpoint` covers
 * an interrupted durability boundary, and `io` covers filesystem failures.
 * `pending-transaction` rejects a candidate read while a prepared or committing
 * transaction awaits recovery; candidate reads never perform that recovery.
 *
 * The canonical-root lock is cooperative and the digest recheck performed
 * immediately before each mutation is not a compare-and-swap. Together they
 * serialize cooperating Lando writers and detect a noncooperative edit, but they
 * do not make the edit set atomic across the filesystem. Payloads carry paths,
 * digests, and modes only; raw file bytes never reach this error.
 */
export class ManagedFileTransactionError extends Schema.TaggedError<ManagedFileTransactionError>()(
  "ManagedFileTransactionError",
  {
    reason: Schema.Literals([
      "path",
      "conflict",
      "io",
      "journal",
      "lock",
      "checkpoint",
      "blocked",
      "pending-transaction",
    ]),
    phase: Schema.Literals(["prepare", "commit", "inspect", "cleanup", "recover"]),
    path: Schema.String.pipe(Schema.check(Schema.isMaxLength(4096))),
    cause: Schema.Union([
      Schema.Literals(["filesystem", "invariant", "interrupted-checkpoint"]),
      StateStoreError,
    ]),
    detail: Schema.optionalKey(
      Schema.String.annotate({
        description: "Payload-free diagnostic for the underlying operation failure.",
      }),
    ),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).pipe(
      Schema.check(Schema.isMaxLength(256)),
    ),
  },
) {
  override readonly message: string = (() => {
    switch (this.reason) {
      case "pending-transaction":
        return "A pending managed-file transaction must finish recovery before this read.";
      case "blocked":
        return "A blocked managed-file transaction requires manual resolution.";
      case "conflict":
        return "A managed-file transaction conflicts with a changed file.";
      case "path":
        return "A managed-file transaction target failed path safety checks.";
      case "journal":
        return "The managed-file transaction journal could not be read or advanced.";
      case "lock":
        return "The managed-file transaction lock could not be acquired.";
      case "checkpoint":
        return "The managed-file transaction was interrupted at a durability checkpoint.";
      case "io":
        return "A filesystem operation failed during the managed-file transaction.";
      default: {
        const exhaustive: never = this.reason;
        return exhaustive;
      }
    }
  })();
}
