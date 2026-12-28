import type {
  ExecutableCommandArgSpec,
  ExecutableCommandFlagSpec,
  ExecutableCommandSpec,
} from "@lando/sdk/plugins";
import type { CommandStreamingMode } from "@lando/sdk/schema";

// Code generators and shell completion import this, so it stays free of Effect and SDK values.

type ProjectedFlag = Omit<ExecutableCommandFlagSpec, "parse" | "default"> & {
  /** The command parses the value itself, so only a run knows what it accepts. */
  readonly parse?: true;
};

/**
 * What a plugin command declares, as plain data that survives JSON. `pluginFlagDefinitions` turns it
 * into the flags of the command line, where `--format` and `--json` are Lando's.
 */
export interface PluginCommandInputs {
  readonly flags: Readonly<Record<string, ProjectedFlag>>;
  readonly args: Readonly<Record<string, Omit<ExecutableCommandArgSpec, "default">>>;
  readonly strict?: boolean;
  readonly streamingMode?: CommandStreamingMode;
}

/**
 * Copies the declared fields by name: a plugin module may hang functions or anything else on its spec.
 * A default stays out, because it can hold a secret nobody marked and no reader needs it. An input
 * with a default is never missing, so `required` stays out with it.
 */
const projectInput = <Type extends string>(
  input: Omit<ExecutableCommandFlagSpec, "type" | "parse"> & { readonly type: Type },
) => ({
  type: input.type,
  ...(input.description === undefined ? {} : { description: input.description }),
  ...(input.valueType === undefined ? {} : { valueType: input.valueType }),
  ...(input.required === undefined || input.default !== undefined ? {} : { required: input.required }),
  ...(input.options === undefined ? {} : { options: [...input.options] }),
  ...(input.multiple === undefined ? {} : { multiple: input.multiple }),
  ...(input.sensitive === undefined ? {} : { sensitive: input.sensitive }),
});

export const projectPluginCommandInputs = (
  spec: Pick<ExecutableCommandSpec, "flags" | "args" | "strict" | "streamingMode">,
): PluginCommandInputs => ({
  flags: Object.fromEntries(
    Object.entries(spec.flags ?? {}).map(([name, flag]) => [
      name,
      { ...projectInput(flag), ...(flag.parse === undefined ? {} : { parse: true }) },
    ]),
  ),
  args: Object.fromEntries(
    Object.entries(spec.args ?? {}).map(([name, arg]) => [
      name,
      { ...projectInput(arg), ...(arg.stdio === undefined ? {} : { stdio: arg.stdio }) },
    ]),
  ),
  // Only an explicit `false` changes parsing, and nothing validates the field on load.
  ...(spec.strict === false ? { strict: false } : {}),
  // Cold surfaces derive the command's advertised formats from this, without the module.
  ...(spec.streamingMode === undefined ? {} : { streamingMode: spec.streamingMode }),
});
