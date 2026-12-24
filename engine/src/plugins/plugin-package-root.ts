import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configRecord } from "@lando/paths/config-sources";

// Shell completion reads installed packages through this module, so it stays free of Effect and SDK values.

/** The user-cache directory of what each package's commands accept, one file per canonical package root. */
export const PLUGIN_COMMAND_INPUTS_NAMESPACE = "plugin-command-inputs";

export interface PluginPackageRoot {
  readonly authored: string;
  readonly canonical: string;
}

export const packageRootPath = (packageRoot: string): string =>
  packageRoot.startsWith("file://") ? fileURLToPath(packageRoot) : packageRoot;

export const authoredPackageRoot = (path: string): string => resolve(packageRootPath(path));

/** Rejects when the package directory cannot be resolved. */
export const realPluginPackageRoot = async (path: string): Promise<PluginPackageRoot> => {
  const authored = authoredPackageRoot(path);
  return { authored, canonical: await realpath(authored) };
};

/** The undecoded manifest inside a parsed `package.json`. */
export const pluginManifestCandidate = (parsed: unknown): unknown =>
  (configRecord(parsed) ? parsed.landoPlugin : undefined) ?? parsed;
