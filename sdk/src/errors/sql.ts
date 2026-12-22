import { Schema } from "effect";

import { DatabaseConnection } from "../schema/database-connection.ts";
import { VolumeInitializationPhase } from "../schema/volume-initialization.ts";

export const SqlCredentialMember = Schema.Literals(["user", "password", "database", "rootPassword"]);
export type SqlCredentialMember = typeof SqlCredentialMember.Type;

/**
 * What a credential failure says about its cause. `transient`: the database did not answer or was
 * still starting, so a later read can succeed. `credential-reference`: a `creds` value did not
 * resolve or resolved to an unusable value. `credential-config`: a `creds` member is missing or
 * names something the database cannot represent. `volume-lock`: the database volume's lock could
 * not be taken. Absent: the database's own answer to an administrator or credential check.
 */
export const SqlCredentialFailureKind = Schema.Literals([
  "transient",
  "credential-reference",
  "credential-config",
  "volume-lock",
]);
export type SqlCredentialFailureKind = typeof SqlCredentialFailureKind.Type;

export class SqlCredentialTargetError extends Schema.TaggedError<SqlCredentialTargetError>()(
  "SqlCredentialTargetError",
  {
    message: Schema.String,
    service: Schema.optional(Schema.String),
    reason: Schema.Literals(["not-running", "unsupported-target", "unsafe-name", "target-changed"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlCredentialAdminAuthError extends Schema.TaggedError<SqlCredentialAdminAuthError>()(
  "SqlCredentialAdminAuthError",
  {
    message: Schema.String,
    service: Schema.String,
    family: DatabaseConnection.fields.family,
    reason: Schema.Literals([
      "admin-user-required",
      "admin-password-required",
      "rejected",
      "insufficient-privilege",
    ]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlCredentialApplyError extends Schema.TaggedError<SqlCredentialApplyError>()(
  "SqlCredentialApplyError",
  {
    message: Schema.String,
    service: Schema.String,
    family: DatabaseConnection.fields.family,
    phase: Schema.Literals(["preflight", "apply", "verify"]),
    mutation: Schema.Literals(["none", "possible", "partial"]),
    retryable: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          "Whether a transient preflight failure can be retried without replaying database writes.",
      }),
    ),
    kind: Schema.optionalKey(
      SqlCredentialFailureKind.annotate({
        description:
          "What the failure says about its cause, recorded in every phase; absent for the database's own answer to an administrator or credential check.",
      }),
    ),
    completed: Schema.Array(SqlCredentialMember),
    exitCode: Schema.optional(Schema.Number),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlServiceNotFoundError extends Schema.TaggedError<SqlServiceNotFoundError>()(
  "SqlServiceNotFoundError",
  {
    message: Schema.String,
    service: Schema.optional(Schema.String),
    available: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlServiceAmbiguousError extends Schema.TaggedError<SqlServiceAmbiguousError>()(
  "SqlServiceAmbiguousError",
  {
    message: Schema.String,
    available: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlConfirmRequiredError extends Schema.TaggedError<SqlConfirmRequiredError>()(
  "SqlConfirmRequiredError",
  {
    message: Schema.String,
    service: Schema.String,
    steps: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        target: Schema.String,
        destructive: Schema.Boolean,
      }),
    ),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlCommandFailedError extends Schema.TaggedError<SqlCommandFailedError>()(
  "SqlCommandFailedError",
  {
    message: Schema.String,
    service: Schema.String,
    command: Schema.Array(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    reason: Schema.optional(Schema.Literals(["exit", "protocol", "provider", "timeout", "stdout-limit"])),
    stderrTail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
    recoverySnapshotId: Schema.optional(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A SQLite target's planned database path cannot be used: the file does not exist yet for a
 * read, a path component is a symbolic link, the path names something other than a regular
 * file, or the nearest existing parent of a database to create is not a directory.
 */
export class SqlDatabasePathError extends Schema.TaggedError<SqlDatabasePathError>()("SqlDatabasePathError", {
  message: Schema.String,
  service: Schema.String,
  path: Schema.String,
  reason: Schema.Literals(["missing", "symlink", "not-a-file", "parent-not-directory"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

export class SqlDumpNotFoundError extends Schema.TaggedError<SqlDumpNotFoundError>()("SqlDumpNotFoundError", {
  message: Schema.String,
  path: Schema.String,
  appRoot: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/**
 * An import or seed dump is empty or lacks its dump tool's completion marker.
 * Raised before the recovery snapshot, so the database is untouched.
 */
export class SqlDumpIncompleteError extends Schema.TaggedError<SqlDumpIncompleteError>()(
  "SqlDumpIncompleteError",
  {
    message: Schema.String,
    path: Schema.String,
    reason: Schema.Literals(["empty", "truncated"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/**
 * A MySQL or MariaDB dump names something the target server does not have. `unsupported`: found while
 * the dump was read, before the recovery snapshot, so the database is untouched. `server-rejected`:
 * the server refused it during the load, after earlier statements ran.
 */
export class SqlDumpIncompatibleError extends Schema.TaggedError<SqlDumpIncompatibleError>()(
  "SqlDumpIncompatibleError",
  {
    message: Schema.String,
    service: Schema.String,
    feature: Schema.Literals(["collation"]),
    /** The missing collation, as the dump or the server names it. */
    missing: Schema.String,
    reason: Schema.Literals(["unsupported", "server-rejected"]),
    exitCode: Schema.optional(Schema.Number),
    stderrTail: Schema.optional(Schema.String),
    recoverySnapshotId: Schema.optional(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlDumpCompressionError extends Schema.TaggedError<SqlDumpCompressionError>()(
  "SqlDumpCompressionError",
  {
    message: Schema.String,
    path: Schema.String,
    compression: Schema.Literals(["gzip", "zstd"]),
    operation: Schema.Literals(["compress", "decompress"]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class SqlRecoveryUnavailableError extends Schema.TaggedError<SqlRecoveryUnavailableError>()(
  "SqlRecoveryUnavailableError",
  {
    message: Schema.String,
    service: Schema.String,
    reason: Schema.String,
    recoveryFile: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlRecoveryOperationError extends Schema.TaggedError<SqlRecoveryOperationError>()(
  "SqlRecoveryOperationError",
  {
    message: Schema.String,
    service: Schema.String,
    operation: Schema.Literals(["reset", "restore", "import", "snapshot"]),
    recoverySnapshotId: Schema.String,
    cause: Schema.Unknown,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class SqlSeedStateError extends Schema.TaggedError<SqlSeedStateError>()("SqlSeedStateError", {
  message: Schema.String,
  service: Schema.String,
  status: Schema.Literals(["unknown", ...VolumeInitializationPhase.literals]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

export class SqlSeedSourceError extends Schema.TaggedError<SqlSeedSourceError>()("SqlSeedSourceError", {
  message: Schema.String,
  service: Schema.String,
  sourceApp: Schema.optional(
    Schema.String.annotate({
      description: "Source app id requested with --from-app or resolved from the source checkout.",
    }),
  ),
  sourceRoot: Schema.optional(
    Schema.String.annotate({
      description:
        "Canonical root of the source checkout requested with --from-path or resolved from the source app.",
    }),
  ),
  sourceService: Schema.optional(
    Schema.String.annotate({
      description: "Database service in the source app that would provide the seed dump.",
    }),
  ),
  sourceFamily: Schema.optional(
    Schema.String.annotate({ description: "Database family of the source service." }),
  ),
  targetFamily: Schema.optional(
    Schema.String.annotate({ description: "Database family of the target service being seeded." }),
  ),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}
