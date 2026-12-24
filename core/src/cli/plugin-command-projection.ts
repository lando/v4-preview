import type { ExecutableCommandArgSpec, ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { CommandStreamingMode } from "@lando/sdk/schema";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import type { CliFlagDefinition } from "./spec/metadata";

// Code generators and shell completion import this, so it stays free of Effect and SDK values.

/** What a plugin command accepts, as plain data that survives JSON. */
export interface PluginCommandInputs {
  readonly flags: Readonly<
    Record<string, CliFlagDefinition & { readonly default?: string | number | boolean }>
  >;
  readonly args: Readonly<Record<string, ExecutableCommandArgSpec>>;
  readonly strict?: boolean;
  readonly streamingMode?: CommandStreamingMode;
}

/** Copies the declared fields by name: a plugin module may hang functions or anything else on its spec. */
const projectArg = (arg: ExecutableCommandArgSpec): ExecutableCommandArgSpec => {
  const hasDefault =
    arg.default !== undefined &&
    arg.sensitive !== true &&
    (typeof arg.default !== "number" || Number.isFinite(arg.default));
  return {
    type: arg.type,
    ...(arg.description === undefined ? {} : { description: arg.description }),
    ...(arg.valueType === undefined ? {} : { valueType: arg.valueType }),
    ...(arg.required === undefined ? {} : { required: arg.required }),
    ...(hasDefault ? { default: arg.default } : {}),
    ...(arg.options === undefined ? {} : { options: [...arg.options] }),
    ...(arg.multiple === undefined ? {} : { multiple: arg.multiple }),
    ...(arg.sensitive === undefined ? {} : { sensitive: arg.sensitive }),
    ...(arg.stdio === undefined ? {} : { stdio: arg.stdio }),
  };
};

export const projectPluginCommandInputs = (
  spec: Pick<ExecutableCommandSpec, "flags" | "args" | "strict" | "streamingMode">,
): PluginCommandInputs => ({
  flags: pluginFlagDefinitions(spec),
  args: Object.fromEntries(Object.entries(spec.args ?? {}).map(([name, arg]) => [name, projectArg(arg)])),
  // Only an explicit `false` changes parsing, and nothing validates the field on load.
  ...(spec.strict === false ? { strict: false } : {}),
  // Cold surfaces derive the command's advertised formats from this, without the module.
  ...(spec.streamingMode === undefined ? {} : { streamingMode: spec.streamingMode }),
});
