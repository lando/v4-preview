import { type ServicePlan, mountTargetCovers } from "@lando/sdk/schema";
import { Result } from "effect";
import { CONTAINER_HELPER_COMMAND_TARGETS, CONTAINER_HELPER_PROFILE_TARGET } from "./container-helper.ts";
import { knobBoolean } from "./podman/compose-knobs-values.ts";
import { SERVICE_ENVIRONMENT_SNAPSHOT_TARGET } from "./service-environment-snapshot.ts";

export const SECRET_FILES_DIRECTORY = "/run/secrets";

/** Paths Lando owns in a service container; a secret file may not replace or sit beneath one. */
const RESERVED_TARGETS = [
  "/run/lando",
  SERVICE_ENVIRONMENT_SNAPSHOT_TARGET,
  CONTAINER_HELPER_PROFILE_TARGET,
  ...CONTAINER_HELPER_COMMAND_TARGETS,
];

/** The engine mounts its own filesystems here at start, which hide whatever was written before. */
const KERNEL_DIRECTORIES = ["/proc", "/sys", "/dev"];

/** `/var/run` links to `/run` in practice, so both spellings name one path. */
const physicalTarget = (target: string): string => target.replace(/^\/var\/run(?=\/|$)/u, "/run");

/** `mountTargetCovers` for paths that may be spelled beneath `/var/run`. */
export const targetCovers = (outer: string, inner: string): boolean =>
  mountTargetCovers(physicalTarget(outer), physicalTarget(inner));

export const reservedSecretFileTarget = (target: string): string | undefined =>
  RESERVED_TARGETS.find((reserved) => targetCovers(reserved, target) || targetCovers(target, reserved));

export const kernelDirectoryNear = (target: string): string | undefined =>
  KERNEL_DIRECTORIES.find((directory) => targetCovers(directory, target) || targetCovers(target, directory));

export const inSecretFilesDirectory = (target: string): boolean =>
  targetCovers(SECRET_FILES_DIRECTORY, target);

/** Whether the service runs with a read-only root filesystem (Compose `read_only`). */
export const hasReadOnlyRoot = (service: Pick<ServicePlan, "extensions">): boolean => {
  const compose = service.extensions.compose;
  const readOnly =
    typeof compose === "object" && compose !== null && "read_only" in compose ? compose.read_only : undefined;
  const parsed =
    typeof readOnly === "boolean" || typeof readOnly === "string"
      ? knobBoolean("read_only", readOnly)
      : undefined;
  return parsed !== undefined && Result.isSuccess(parsed) && parsed.success === true;
};
