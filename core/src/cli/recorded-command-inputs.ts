import type {
  RecordedCommandInputs,
  RecordedCommandOwner,
  RecordedCommandSpec,
} from "@lando/engine/composition";
import { BUILT_IN_COMMAND_META_BY_ID } from "./built-in-command-meta";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import { currentPluginCommandInputs, readStoredPluginCommandInputs } from "./plugin-command-inputs-file";
import type { PluginCommandInputs } from "./plugin-command-projection";

/** What each command accepts, from built-in metadata, bundled descriptors, and stored plugin inputs. */
export const recordedCommandInputs: RecordedCommandInputs = async ({ ids, plugins, cacheRoot }) => {
  const stored = new Map<string, ReturnType<typeof readStoredPluginCommandInputs>>();
  const pluginInputs = async (
    id: string,
    { pluginName, bundled, implementation }: RecordedCommandOwner,
  ): Promise<PluginCommandInputs | undefined> => {
    if (bundled)
      return BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id && row.pluginName === pluginName);
    if (implementation === undefined || cacheRoot === undefined) return undefined;
    const { realpath } = implementation;
    const record = stored.get(realpath) ?? readStoredPluginCommandInputs(cacheRoot, realpath);
    stored.set(realpath, record);
    return currentPluginCommandInputs(await record, implementation)?.[id];
  };
  const specOf = async (id: string): Promise<RecordedCommandSpec | undefined> => {
    // A plugin can declare a built-in's id, but never answers to it.
    if (Object.hasOwn(BUILT_IN_COMMAND_META_BY_ID, id)) return BUILT_IN_COMMAND_META_BY_ID[id];
    const owner = plugins.get(id);
    const inputs = owner === undefined ? undefined : await pluginInputs(id, owner);
    if (owner === undefined || inputs === undefined) return undefined;
    return { ...inputs, id, ...(owner.bundled ? {} : { lastSeen: true }) };
  };
  const specs = await Promise.all(ids.map(async (id) => [id, await specOf(id)] as const));
  return new Map(specs.flatMap(([id, spec]) => (spec === undefined ? [] : [[id, spec] as const])));
};
