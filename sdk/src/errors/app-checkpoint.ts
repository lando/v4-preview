import { Schema } from "effect";

const checkpointFields = {
  message: Schema.String.annotate({ description: "Human-readable reason the checkpoint operation failed." }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "Action the operator can take to resolve the failure or recover data.",
  }),
  reason: Schema.optional(Schema.String).annotate({
    description: "Machine-readable failure detail, if known.",
  }),
  checkpointId: Schema.optional(Schema.String).annotate({
    description: "Identifier of the affected checkpoint.",
  }),
  recoveryCheckpointId: Schema.optional(Schema.String).annotate({
    description: "Identifier of a retained pre-restore recovery checkpoint.",
  }),
  cause: Schema.optional(Schema.Unknown).annotate({
    description: "Underlying failure, such as a snapshot provider error.",
  }),
};

export class AppCheckpointNotFoundError extends Schema.TaggedError<AppCheckpointNotFoundError>()(
  "AppCheckpointNotFoundError",
  checkpointFields,
) {}

export class AppCheckpointConflictError extends Schema.TaggedError<AppCheckpointConflictError>()(
  "AppCheckpointConflictError",
  checkpointFields,
) {}

export class AppCheckpointRestoreError extends Schema.TaggedError<AppCheckpointRestoreError>()(
  "AppCheckpointRestoreError",
  checkpointFields,
) {}
