import { LandofileValidationError } from "@lando/sdk/errors";
import type { BindMountPlan, InlineMountPlan, ServiceConfig, ValidationIssuePath } from "@lando/sdk/schema";
import {
  type MountAuthoringContext,
  bindSource,
  compileInlineMount,
  isAppRelativeSource,
  mountInputError,
  permissionMode,
} from "./authored-mount-entry.ts";
import { configSource } from "./config-definition.ts";
import { plannedContainerDestination } from "./storage.ts";

type ConfigMountPlan = BindMountPlan | InlineMountPlan;

/** Compile grants without reading files; the plan's config-file loader owns the single content read. */
export const compileConfigMounts = (
  context: MountAuthoringContext,
  grants: ServiceConfig["configs"],
):
  | readonly { readonly mount: ConfigMountPlan; readonly path: ValidationIssuePath }[]
  | LandofileValidationError => {
  const mounts: Array<{ readonly mount: ConfigMountPlan; readonly path: ValidationIssuePath }> = [];
  for (const [index, grant] of (grants ?? []).entries()) {
    const path = ["services", context.serviceName, "configs", index];
    const name = grant.source ?? "";
    const definition = context.configs?.[name];
    const source = definition === undefined ? undefined : configSource(name, definition);
    if (source === undefined)
      return mountInputError(
        context,
        [path, ["configs", name]],
        `Service ${context.serviceName} grants Compose config ${name}, which is not defined under top-level configs.`,
        `Define configs.${name} with file or content, or remove the grant.`,
      );
    if (source.kind === "invalid")
      return mountInputError(context, [path, source.path], source.message, source.remediation);
    const target = plannedContainerDestination(grant.target ?? `/${name}`, context.appRoot, path);
    if (target instanceof LandofileValidationError) return target;
    if (source.kind === "content") {
      const mount = compileInlineMount(
        context,
        { target, content: source.content, mode: grant.mode },
        { content: ["configs", name, "content"], mode: [...path, "mode"] },
      );
      if (mount instanceof LandofileValidationError) return mount;
      mounts.push({ path, mount });
      continue;
    }
    const fileMode = grant.mode === undefined ? undefined : permissionMode(grant.mode);
    if (grant.mode !== undefined && fileMode === undefined)
      return mountInputError(
        context,
        [[...path, "mode"]],
        "Compose config mode must be an integer permission mode or an octal string between 0000 and 7777.",
        'Use a leading-zero octal mode such as 0444 in YAML, a quoted octal string such as "0444", or a decimal integer such as 292.',
      );
    mounts.push({
      path,
      mount: {
        type: "bind",
        origin: "authored",
        source: bindSource(source.file, context.appRoot),
        ...(isAppRelativeSource(source.file) ? { relativeTo: "app" } : {}),
        target,
        readOnly: true,
        createHostPath: false,
        realization: "passthrough",
        ...(fileMode === undefined ? {} : { fileMode }),
      },
    });
  }
  return mounts;
};
