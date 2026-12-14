import { Schema } from "effect";

const safeText = Schema.NonEmptyString.check(Schema.isPattern(/\S/u), Schema.isMaxLength(1024));
const failureMessage = { message: safeText, remediation: safeText };

export class ExecutionPolicyError extends Schema.TaggedError<ExecutionPolicyError>()(
  "ExecutionPolicyError",
  failureMessage,
) {}

export class ExecutionSessionClosedError extends Schema.TaggedError<ExecutionSessionClosedError>()(
  "ExecutionSessionClosedError",
  failureMessage,
) {}

export class ExecutionCapabilityUnavailableError extends Schema.TaggedError<ExecutionCapabilityUnavailableError>()(
  "ExecutionCapabilityUnavailableError",
  {
    ...failureMessage,
    capability: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  },
) {}

export class ExecutionProcessStateError extends Schema.TaggedError<ExecutionProcessStateError>()(
  "ExecutionProcessStateError",
  failureMessage,
) {}

export class ExecutionArtifactError extends Schema.TaggedError<ExecutionArtifactError>()(
  "ExecutionArtifactError",
  failureMessage,
) {}

export const ExecutionError = Schema.Union([
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  ExecutionCapabilityUnavailableError,
  ExecutionProcessStateError,
  ExecutionArtifactError,
]);
export type ExecutionError = typeof ExecutionError.Type;
