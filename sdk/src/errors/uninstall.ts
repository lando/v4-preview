import { Schema } from "effect";
import { PurgeProofFailure } from "../schema/purge.ts";

export class UninstallProtectedPathError extends Schema.TaggedError<UninstallProtectedPathError>()(
  "UninstallProtectedPathError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class UninstallUndoUnavailableError extends Schema.TaggedError<UninstallUndoUnavailableError>()(
  "UninstallUndoUnavailableError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    file: Schema.String,
  },
) {}

export class UninstallUndoNeedsPurgeError extends Schema.TaggedError<UninstallUndoNeedsPurgeError>()(
  "UninstallUndoNeedsPurgeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    undo: Schema.Array(Schema.String),
  },
) {}

export class UninstallUndoUnknownError extends Schema.TaggedError<UninstallUndoUnknownError>()(
  "UninstallUndoUnknownError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    unknown: Schema.Array(Schema.String),
    known: Schema.Array(Schema.String),
  },
) {}

export class UninstallContributionConflictError extends Schema.TaggedError<UninstallContributionConflictError>()(
  "UninstallContributionConflictError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    maintainerId: Schema.String,
    stepId: Schema.String,
    reason: Schema.Literals(["duplicate", "reserved"]),
  },
) {}

export class UninstallRuntimeDirError extends Schema.TaggedError<UninstallRuntimeDirError>()(
  "UninstallRuntimeDirError",
  {
    message: Schema.String,
    path: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

export class UninstallForgetEngineNeedsPurgeError extends Schema.TaggedError<UninstallForgetEngineNeedsPurgeError>()(
  "UninstallForgetEngineNeedsPurgeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    engines: Schema.Array(Schema.String),
  },
) {}

export class UninstallForgetEngineUnknownError extends Schema.TaggedError<UninstallForgetEngineUnknownError>()(
  "UninstallForgetEngineUnknownError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    unknown: Schema.Array(Schema.String),
    known: Schema.Array(Schema.String),
  },
) {}

/** The refusal for records that name no engine: a waiver cannot cover them. */
export class UninstallUnattributableRecordsError extends Schema.TaggedError<UninstallUnattributableRecordsError>()(
  "UninstallUnattributableRecordsError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    records: Schema.Array(
      Schema.Struct({
        providerId: Schema.String,
        kind: Schema.String,
        appRoots: Schema.Array(Schema.String),
        resources: Schema.Number,
      }),
    ),
  },
) {}

/** The refusal a plain `--purge` gets while a recorded engine cannot be verified. */
export class UninstallUnverifiedEnginesError extends Schema.TaggedError<UninstallUnverifiedEnginesError>()(
  "UninstallUnverifiedEnginesError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    claims: Schema.Array(
      Schema.Struct({
        proofFailure: Schema.optionalKey(PurgeProofFailure),
        id: Schema.String,
        engine: Schema.String,
        endpoint: Schema.String,
        kind: Schema.String,
        appRoots: Schema.Array(Schema.String),
        resources: Schema.Number,
      }),
    ),
  },
) {}

export class UninstallRelocatedStorageError extends Schema.TaggedError<UninstallRelocatedStorageError>()(
  "UninstallRelocatedStorageError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    entry: Schema.Literals(["runtime", "storage"]),
    link: Schema.String,
    target: Schema.optionalKey(Schema.String),
    dataRoot: Schema.String,
  },
) {}

export class UninstallResourceCleanupError extends Schema.TaggedError<UninstallResourceCleanupError>()(
  "UninstallResourceCleanupError",
  {
    message: Schema.String,
    removed: Schema.Array(Schema.String),
    retained: Schema.Array(Schema.String),
    failed: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    cause: Schema.optional(Schema.Unknown),
  },
) {}
