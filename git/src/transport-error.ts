import { displaySource, omitSourceUrls } from "@lando/redaction/source-url";
import { Schema } from "effect";

export class GitTransportError extends Schema.TaggedError<GitTransportError>()("GitTransportError", {
  message: Schema.String,
  source: Schema.String,
  kind: Schema.Literals(["invalid-locator", "missing-executable", "not-found", "auth", "fetch-failed"]),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  expected: Schema.optionalKey(Schema.String),
  actual: Schema.optionalKey(Schema.String),
  transient: Schema.optionalKey(Schema.Literal(true)),
}) {}

const GIT_AUTH_SIGNATURE =
  /Authentication failed|could not read (?:Username|Password)|Permission denied \(publickey|terminal prompts disabled|HTTP Basic: Access denied|returned error: (?:401|403)\b/iu;
// Network conditions a later attempt can outlive; anything else from host Git is not retried.
const GIT_TRANSIENT_SIGNATURE =
  /Connection timed out|Operation timed out|Connection refused|Network is unreachable|No route to host|Connection reset by peer|Temporary failure in name resolution|Could not resolve host/iu;

export const isGitAuthFailure = (message: string): boolean =>
  GIT_AUTH_SIGNATURE.test(omitSourceUrls(message));
export const isTransientGitFailure = (message: string): boolean => GIT_TRANSIENT_SIGNATURE.test(message);

export const gitProcessFailure = (
  source: string,
  message: string,
  remediation?: string,
): GitTransportError => {
  const auth = isGitAuthFailure(message);
  return new GitTransportError({
    kind: auth ? "auth" : "fetch-failed",
    source: displaySource(source),
    message: displaySource(message),
    remediation: displaySource(
      remediation ?? "Check the source coordinates, credentials and cache permissions, then retry.",
    ),
    ...(!auth && isTransientGitFailure(message) ? { transient: true } : {}),
  });
};
