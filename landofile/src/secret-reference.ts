import type { SecretReferenceInvalidError } from "@lando/sdk/errors";
import { type ParsedSecretReference, parseSecretReference } from "@lando/sdk/secrets";
import { Result } from "effect";

const EXACT_SECRET_REFERENCE = /^\$\{secret:([^}]+)\}$/u;

export const exactSecretReferenceId = (value: string): string | undefined =>
  EXACT_SECRET_REFERENCE.exec(value)?.[1];

export const exactSecretReference = (
  value: string,
): ParsedSecretReference | SecretReferenceInvalidError | undefined => {
  const raw = exactSecretReferenceId(value);
  return raw === undefined ? undefined : Result.merge(parseSecretReference(raw));
};
