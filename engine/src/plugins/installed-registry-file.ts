import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configRecord } from "@lando/paths/config-sources";

// Shell completion reads the registry through this module, so it stays free of Effect and SDK values.

export const installedPluginRegistryPath = (pluginsRoot: string): string =>
  join(pluginsRoot, "registry.json");

const corruptRegistryError = (path: string, cause: unknown): Error =>
  new Error(`Installed plugin registry is corrupt: ${path}. ${String(cause)}`);

/** Undecoded registry entries by plugin name; a missing registry is empty. */
export const readRawInstalledPluginRegistry = async (
  pluginsRoot: string,
): Promise<Record<string, unknown>> => {
  const path = installedPluginRegistryPath(pluginsRoot);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    throw corruptRegistryError(path, cause);
  }
  if (!configRecord(parsed)) throw corruptRegistryError(path, "registry root is not an object");
  return parsed;
};
