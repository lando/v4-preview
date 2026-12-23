import { ProviderInternalError, type ProviderUnavailableError } from "@lando/sdk/errors";
import { CONTAINER_USER_PATTERN, isContainerUser } from "@lando/sdk/schema";
import { Effect } from "effect";

import { type ImageConfig, type ImageConfigInspectionInput, inspectImageConfig } from "./image-config.ts";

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

/**
 * Reads the base image's configuration (configured user and declared `VOLUME`
 * paths) without running anything inside it, in one inspect. The user is raw:
 * callers validate it with `validateDockerfileUser` only when the derived
 * Dockerfile will name it, so a volume-only read cannot fail on a user the
 * build never uses.
 */
export const inspectInheritedImageConfig = (
  input: Pick<ImageConfigInspectionInput, "baseRef" | "providerId" | "request">,
): Effect.Effect<ImageConfig, ProviderUnavailableError | ProviderInternalError> =>
  inspectImageConfig({ ...input, subject: "inherited image" });
