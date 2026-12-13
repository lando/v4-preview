/**
 * `meta:setup` flag definitions and provider-scoped plugin flag selection.
 */
import { SETUP_BUILTIN_FLAGS, SETUP_COMMAND_FLAGS } from "../../built-in-command-meta";
import { BUNDLED_SETUP_FLAG_CONTRIBUTIONS } from "../../generated/setup-plugin-flags";
import { mergeSetupPluginFlags } from "../../setup-plugin-flags-merge";
import { contributedSetupInputFlags } from "./setup-inputs";

export { SETUP_BUILTIN_FLAGS, SETUP_COMMAND_FLAGS };

// Universal output flags (`--format`/`--json`) come from the base command; reserve
// their names so a plugin cannot silently shadow them.
const SETUP_RESERVED_FLAG_NAMES = [...Object.keys(SETUP_BUILTIN_FLAGS), "format", "json"];

export const SETUP_PLUGIN_FLAGS = mergeSetupPluginFlags(
  SETUP_RESERVED_FLAG_NAMES,
  BUNDLED_SETUP_FLAG_CONTRIBUTIONS,
);

export const contributedSetupFlagNamesForProvider = (providerId: string): ReadonlyArray<string> =>
  BUNDLED_SETUP_FLAG_CONTRIBUTIONS.filter((contribution) => contribution.providers.includes(providerId)).map(
    (contribution) => contribution.flag.name,
  );

export const contributedSetupFlagsForProvider = (
  input: unknown,
  providerId: string,
): Record<string, unknown> => {
  const flags = contributedSetupInputFlags(input);
  const result: Record<string, unknown> = {};
  if (flags === undefined) return result;
  for (const name of contributedSetupFlagNamesForProvider(providerId)) {
    const value = flags[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
};
