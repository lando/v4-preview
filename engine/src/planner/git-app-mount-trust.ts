import { type ServicePlan, serviceAppMount } from "@lando/sdk/schema";
import { GIT_SAFE_DIRECTORY } from "@lando/sdk/secrets";

const COUNT = "GIT_CONFIG_COUNT";

/**
 * Let git work at the app mount as any user.
 *
 * Git refuses a repository owned by someone other than the user running it. How the host's owner
 * looks inside a container depends on the engine, so every service with an app mount trusts exactly
 * that path. The entry follows any the service already sets. A count git itself would reject, or one
 * planning cannot read, leaves no safe place to append, so it stays as it is.
 */
export const withGitAppMountTrust = <S extends Pick<ServicePlan, "mounts" | "environment">>(
  service: S,
): S => {
  const target = serviceAppMount(service)?.target;
  const authored = service.environment[COUNT] ?? "0";
  if (target === undefined || typeof authored !== "string" || !/^\d{1,9}$/u.test(authored)) return service;
  const index = Number(authored);
  return {
    ...service,
    environment: {
      ...service.environment,
      [COUNT]: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: GIT_SAFE_DIRECTORY,
      [`GIT_CONFIG_VALUE_${index}`]: target,
    },
  };
};
