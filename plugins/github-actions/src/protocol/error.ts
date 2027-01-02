import { Schema } from "effect";

const message = "The workflow protocol input could not be processed safely.";
const remedies = {
  "invalid-file": "Check the file command names, paths, UTF-8 encoding and multiline delimiters.",
  "invalid-command":
    "Check the command syntax, line endings and stop token. Use environment files for updates.",
  limit: "Reduce the size or number of commands, masks and output records.",
  "invalid-stream": "Send frames in order and close each stream once, after its final frame.",
} as const;

class ProtocolError extends Schema.TaggedError<ProtocolError>()("GithubActionsProtocolError", {
  reason: Schema.Literals(["invalid-file", "invalid-command", "limit", "invalid-stream"]),
  message: Schema.Literal(message),
  remediation: Schema.Literals(Object.values(remedies)),
}) {}

export const protocolError = (reason: keyof typeof remedies) =>
  new ProtocolError({ reason, message, remediation: remedies[reason] });
