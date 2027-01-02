import type {
  RecordedCommandInputs,
  RecordedCommandOwner,
  RecordedCommandSpec,
} from "@lando/engine/composition";
import { BUILT_IN_COMMAND_META_BY_ID } from "./built-in-command-meta";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import { readColdPluginCommands } from "./plugin-command-inputs";
import { currentPluginCommandInputs, readStoredPluginCommandInputs } from "./plugin-command-inputs-file";
import type { PluginCommandInputs } from "./plugin-command-projection";

/** What each command accepts, from built-in metadata, bundled descriptors, and stored plugin inputs. */
export const recordedCommandInputs: RecordedCommandInputs = async ({
  ids,
  plugins,
  cacheRoot,
  coldEnv,
  coldCwd,
}) => {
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
  // A bootstrap-none caller has no plugin graph; resolve installed plugins cold, still without
  // loading a module. Only masking reads this, so a disabled plugin's declaration may answer.
  let cold: Promise<ReadonlyMap<string, PluginCommandInputs>> | undefined;
  const coldInputs = async (id: string): Promise<PluginCommandInputs | undefined> => {
    if (coldEnv === undefined) return undefined;
    cold ??= readColdPluginCommands({
      env: coldEnv,
      paths: {},
      disable: [],
      ...(coldCwd === undefined ? {} : { appRoot: coldCwd }),
    }).then(async (commands) => {
      const wanted = commands.filter((command) => ids.includes(command.id));
      const entries = await Promise.all(
        wanted.map(async (command) => [command.id, await command.inputs()] as const),
      );
      return new Map(
        entries.flatMap(([commandId, inputs]) =>
          inputs === undefined ? [] : [[commandId, inputs] as const],
        ),
      );
    });
    return (await cold).get(id);
  };
  const specOf = async (id: string): Promise<RecordedCommandSpec | undefined> => {
    // A plugin can declare a built-in's id, but never answers to it.
    if (Object.hasOwn(BUILT_IN_COMMAND_META_BY_ID, id)) return BUILT_IN_COMMAND_META_BY_ID[id];
    const owner = plugins.get(id);
    const inputs = owner === undefined ? await coldInputs(id) : await pluginInputs(id, owner);
    if (inputs === undefined) return undefined;
    return { ...inputs, id, ...(owner?.bundled === true ? {} : { lastSeen: true }) };
  };
  const specs = await Promise.all(ids.map(async (id) => [id, await specOf(id)] as const));
  return new Map(specs.flatMap(([id, spec]) => (spec === undefined ? [] : [[id, spec] as const])));
};
