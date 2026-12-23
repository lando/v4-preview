import { createHash } from "node:crypto";
import { joinFor, normalizeHostPlatform } from "./paths-platform.ts";

export const PRIVATE_MOUNTS_DIR_NAME = "private-mounts";

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * Case-insensitive-safe, Windows-reserved-name-safe directory segment for one service container.
 * Bounded to 33 characters so the full copy path stays within Windows' legacy MAX_PATH limit.
 */
export const privateMountContainerSegment = (containerName: string): string => {
  const readable = containerName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, "-")
    .slice(0, 16);
  return `${readable}-${sha256Hex(containerName).slice(0, 16)}`;
};

/** Root directory holding per-app, per-provider, per-container private file-mount copies. */
export const privateMountsDir = (userDataRoot: string, platform = normalizeHostPlatform()): string =>
  joinFor(platform)(userDataRoot, PRIVATE_MOUNTS_DIR_NAME);

/** One app owner's private file-mount copies across all providers. */
export const privateMountsOwnerDir = (
  userDataRoot: string,
  ownerKey: string,
  platform = normalizeHostPlatform(),
): string => joinFor(platform)(userDataRoot, PRIVATE_MOUNTS_DIR_NAME, ownerKey);

/** One app owner's private file-mount copies for a single provider. */
export const privateMountsProviderDir = (
  userDataRoot: string,
  ownerKey: string,
  providerId: string,
  platform = normalizeHostPlatform(),
): string => joinFor(platform)(userDataRoot, PRIVATE_MOUNTS_DIR_NAME, ownerKey, providerId);

/** The private file-mount copies one service container binds, under an owner and provider. */
export const privateMountsContainerDir = (
  userDataRoot: string,
  ownerKey: string,
  providerId: string,
  containerName: string,
  platform = normalizeHostPlatform(),
): string =>
  joinFor(platform)(
    userDataRoot,
    PRIVATE_MOUNTS_DIR_NAME,
    ownerKey,
    providerId,
    privateMountContainerSegment(containerName),
  );

/** Scoped directory for one ephemeral service run under an owner and provider; never collides with container segments. */
export const privateMountsEphemeralDir = (
  userDataRoot: string,
  ownerKey: string,
  providerId: string,
  runId: string,
  platform = normalizeHostPlatform(),
): string => joinFor(platform)(userDataRoot, PRIVATE_MOUNTS_DIR_NAME, ownerKey, providerId, `.e-${runId}`);
