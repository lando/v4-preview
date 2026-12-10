import type { SecretReferenceInvalidError } from "@lando/sdk/errors";
import type { ExecutionSiteMatch } from "@lando/sdk/landofile/execution-sites";
import { type ParsedSecretReference, parseSecretReference } from "@lando/sdk/secrets";
import { Result } from "effect";

const EXACT_SECRET_REFERENCE = /^\$\{secret:([^}]+)\}$/u;

/**
 * Shell command sites that Lando lowers itself at invocation instead of rejecting
 * the reference at load. argv forms and every other command site stay rejected.
 */
export const isLoweredSecretReferenceSite = (
  match: ExecutionSiteMatch | undefined,
  path: readonly (string | number)[],
): boolean => {
  if (match === undefined) return false;
  switch (match.site) {
    case "tooling-cmd":
    case "tooling-task":
    case "tooling-var":
      return match.relativePath.length === 0;
    case "tooling-cmds":
      return (
        typeof match.relativePath[0] === "number" &&
        (match.relativePath.length === 1 ||
          (match.relativePath.length === 2 && match.relativePath[1] === "cmd"))
      );
    case "event-step": {
      const leaf = path.at(-1);
      return (
        match.relativePath.length === 0 && (typeof leaf === "number" || leaf === "cmd" || leaf === "defer")
      );
    }
    default:
      return false;
  }
};

export const exactSecretReferenceId = (value: string): string | undefined =>
  EXACT_SECRET_REFERENCE.exec(value)?.[1];

export const exactSecretReference = (
  value: string,
): ParsedSecretReference | SecretReferenceInvalidError | undefined => {
  const raw = exactSecretReferenceId(value);
  return raw === undefined ? undefined : Result.merge(parseSecretReference(raw));
};

export const isServiceEnvironmentSecretReference = (
  value: string,
  path: ReadonlyArray<string | number>,
): boolean =>
  path.length === 4 &&
  path[0] === "services" &&
  typeof path[1] === "string" &&
  path[2] === "environment" &&
  typeof path[3] === "string" &&
  exactSecretReferenceId(value) !== undefined;
