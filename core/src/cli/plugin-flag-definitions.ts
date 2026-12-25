import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { PluginCommandInputs } from "./plugin-command-projection";
import { yesFlag } from "./spec/confirmation-flag";
import { commandResultFormats, universalFormatFlagDefs } from "./spec/format-capabilities";
import type { CliFlagDefinition } from "./spec/metadata";

// Code generators import this directly, so it stays free of runtime imports.
export const pluginFlagDefinitions = (
  spec: Pick<ExecutableCommandSpec | PluginCommandInputs, "flags" | "streamingMode">,
): Readonly<Record<string, CliFlagDefinition>> => {
  const flags: Record<string, CliFlagDefinition> = { ...universalFormatFlagDefs };
  for (const [name, definition] of Object.entries(spec.flags ?? {})) {
    if (name === "yes") {
      flags[name] = yesFlag(definition.description);
      continue;
    }
    flags[name] = {
      name,
      type: definition.type === "boolean" || definition.type === "number" ? definition.type : "option",
      ...(definition.valueType === undefined ? {} : { valueType: definition.valueType }),
      ...(definition.description === undefined ? {} : { description: definition.description }),
      ...(definition.multiple === undefined ? {} : { multiple: definition.multiple }),
      ...(definition.options === undefined ? {} : { options: definition.options }),
      ...(definition.sensitive === true ? { sensitive: true } : {}),
    };
  }
  // `--format` and `--json` are always Lando's: they offer exactly the formats the command produces.
  flags.format = { ...universalFormatFlagDefs.format, options: [...commandResultFormats(spec)] };
  flags.json = universalFormatFlagDefs.json;
  return flags;
};
