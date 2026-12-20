import type { ServiceFeatureContext } from "@lando/sdk/services";

type ProcessField = "command" | "entrypoint" | "workingDirectory" | "user";

/**
 * Plan a runtime's process: the authored command, or Lando's keep-alive as direct argv. With no
 * authored entrypoint the keep-alive also clears the image's, so an ENTRYPOINT such as
 * `cypress run` cannot consume it. Returns whether the keep-alive is the process that runs.
 */
export const applyRuntimeProcess = (
  ctx: Pick<ServiceFeatureContext, "normalizedConfig" | "setCommand" | "setEntrypoint">,
  keepAlive: ReadonlyArray<string>,
): boolean => {
  const { command, entrypoint } = ctx.normalizedConfig;
  if (command !== undefined) {
    ctx.setCommand(command);
    return false;
  }
  ctx.setCommand([...keepAlive]);
  if (entrypoint === undefined) {
    ctx.setEntrypoint([]);
    return true;
  }
  return Array.isArray(entrypoint) && entrypoint.length === 0;
};

/** Apply only present fields, in caller order; service-specific defaults stay at the caller. */
export const applyAuthoredProcessFields = (
  ctx: Pick<
    ServiceFeatureContext,
    "normalizedConfig" | "setCommand" | "setEntrypoint" | "setWorkingDirectory" | "setUser"
  >,
  fields: readonly ProcessField[] = ["command", "entrypoint", "workingDirectory", "user"],
): void => {
  const service = ctx.normalizedConfig;
  for (const field of fields) {
    switch (field) {
      case "command":
        if (service.command !== undefined) ctx.setCommand(service.command);
        break;
      case "entrypoint":
        if (service.entrypoint !== undefined) ctx.setEntrypoint(service.entrypoint);
        break;
      case "workingDirectory":
        if (service.working_dir !== undefined) ctx.setWorkingDirectory(service.working_dir);
        break;
      case "user":
        if (service.user !== undefined) ctx.setUser(service.user);
        break;
      default:
        field satisfies never;
    }
  }
};
