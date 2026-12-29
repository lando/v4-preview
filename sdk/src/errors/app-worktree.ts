import { Schema } from "effect";

export class AppWorktreeError extends Schema.TaggedError<AppWorktreeError>()("AppWorktreeError", {
  message: Schema.String.annotate({ description: "Human-readable reason the worktree operation failed." }),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)).annotate({
    description: "Action the operator can take to resolve the failure.",
  }),
  reason: Schema.optional(Schema.String).annotate({
    description: "Machine-readable failure detail, if known.",
  }),
  path: Schema.optional(Schema.String).annotate({
    description: "Path of the affected Git worktree, if known.",
  }),
  cause: Schema.optional(Schema.Unknown).annotate({
    description: "Underlying failure, such as a Git error.",
  }),
}) {}
