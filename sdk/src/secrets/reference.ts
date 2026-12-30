import { Result, Schema } from "effect";

import { SecretReferenceInvalidError } from "../errors/secret.ts";
import { parseReferenceSyntax } from "./reference-syntax.ts";

const ParsedSecretReference = Schema.Struct({
  raw: Schema.String,
  scheme: Schema.optionalKey(Schema.String),
  key: Schema.String,
});

export type ParsedSecretReference = typeof ParsedSecretReference.Type;

export const parseSecretReference = (
  raw: string,
): Result.Result<ParsedSecretReference, SecretReferenceInvalidError> => {
  const parsed = parseReferenceSyntax(raw);
  if (parsed !== undefined) return Result.succeed(parsed);
  return Result.fail(
    new SecretReferenceInvalidError({
      message: "Invalid secret reference.",
      reference: raw,
      remediation:
        "Use a bare secret id or scheme://path with two to four nonempty segments and an optional ?attribute=value query.",
    }),
  );
};
