import { ProviderInternalError } from "@lando/sdk/errors";
import { CONTAINER_USER_PATTERN, isContainerUser } from "@lando/sdk/schema";
import { Effect } from "effect";

export const validateDockerfileUser = (
  value: unknown,
  field: string,
  providerId: string,
  operation = "buildArtifact",
): Effect.Effect<string, ProviderInternalError> =>
  typeof value === "string" && isContainerUser(value)
    ? Effect.succeed(value)
    : Effect.fail(
        new ProviderInternalError({
          providerId,
          operation,
          message: `Invalid ${field}: expected a Docker USER token matching ${CONTAINER_USER_PATTERN}; whitespace, control characters, and backslashes are not allowed.`,
          remediation:
            "Use a non-empty user or user:group identity containing only letters, digits, underscores, dots, and hyphens, starting each part with a letter, digit, or underscore.",
        }),
      );
