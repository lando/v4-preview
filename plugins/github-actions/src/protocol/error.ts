import { Schema } from "effect";

const reasons = ["invalid-file", "invalid-command", "limit", "invalid-stream"] as const;
class ProtocolError extends Schema.TaggedError<ProtocolError>()("GithubActionsProtocolError", {
  reason: Schema.Literals(reasons),
  message: Schema.Literal("The workflow protocol input could not be processed safely."),
}) {}
export const protocolError = (reason: (typeof reasons)[number]) =>
  new ProtocolError({
    reason,
    message: "The workflow protocol input could not be processed safely.",
  });
