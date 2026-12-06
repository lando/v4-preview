import { ProviderInternalError, type ProviderUnavailableError } from "@lando/sdk/errors";
import { CONTAINER_USER_PATTERN, isContainerUser } from "@lando/sdk/schema";
import { Effect } from "effect";

import { type ImageConfigInspectionInput, inspectImageConfig } from "./image-config.ts";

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
 * Reads the image's configured user without running anything inside it. The
 * result is the identity a create request must name explicitly when a user
 * namespace is in play, and an empty configuration means root.
 */
export const inspectImageUser = (
  input: ImageConfigInspectionInput,
): Effect.Effect<string, ProviderUnavailableError | ProviderInternalError> =>
  inspectImageConfig(input).pipe(
    Effect.flatMap((config) =>
      validateDockerfileUser(
        config.user === undefined || config.user === "" ? "root" : config.user,
        `${input.subject ?? "image"} user`,
        input.providerId,
        input.operation ?? "buildArtifact",
      ),
    ),
  );

export const inspectInheritedImageUser = (
  input: Pick<ImageConfigInspectionInput, "baseRef" | "providerId" | "request">,
): Effect.Effect<string, ProviderUnavailableError | ProviderInternalError> =>
  inspectImageUser({ ...input, subject: "inherited image" });
