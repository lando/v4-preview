import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginImplementationIdentity } from "@lando/engine/plugins/implementation-identity";
import { readRawInstalledPluginRegistry } from "@lando/engine/plugins/installed-registry-file";
import {
  type PluginCommandEntry,
  type PluginManifestEntry,
  type PluginManifestSource,
  selectPluginManifests,
} from "@lando/engine/plugins/manifest-selection";
import { pluginManifestCandidate, realPluginPackageRoot } from "@lando/engine/plugins/plugin-package-root";
import type { PathInputs } from "@lando/paths";
import { configRecord } from "@lando/paths/config-sources";
import type { CommandContribution, PluginManifest } from "@lando/sdk/schema";
import { hasNoBuiltInCollision } from "./built-in-command-facts";
import {
  BUNDLED_COMMAND_DESCRIPTORS,
  BUNDLED_PLUGIN_MANIFESTS,
} from "./generated/bundled-command-descriptors";
import {
  type StoredPluginCommandInputs,
  currentPluginCommandInputs,
  readStoredPluginCommandInputs,
} from "./plugin-command-inputs-file";
import type { PluginCommandInputs } from "./plugin-command-projection";
import { resolvableLandoPaths } from "./resolvable-lando-paths";

// Shell completion answers from this module on every key press. It must never import a plugin, Effect,
// or an SDK value, so manifests get structural checks here and full validation only in dispatch.

export type { PluginCommandInputs } from "./plugin-command-projection";

/** A plugin command as dispatch would select it, known without loading the plugin. */
export interface ColdPluginCommand {
  readonly id: string;
  readonly pluginName: string;
  readonly source: PluginManifestSource;
  readonly summary: string;
  readonly descriptor: CommandContribution;
  /** What it accepts, or undefined until its current files have been loaded once. */
  readonly inputs: () => Promise<PluginCommandInputs | undefined>;
}

const COMMAND_TOKEN = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)*$/u;
const isToken = (value: unknown): value is string => typeof value === "string" && COMMAND_TOKEN.test(value);
const isNotice = (value: unknown): boolean =>
  configRecord(value) && typeof value.since === "string" && typeof value.note === "string";
const isAlias = (value: unknown): boolean =>
  isToken(value) ||
  (configRecord(value) &&
    isToken(value.name) &&
    (value.deprecated === undefined || isNotice(value.deprecated)));
const isDescriptor = (value: unknown): value is CommandContribution =>
  configRecord(value) &&
  isToken(value.id) &&
  value.id.includes(":") &&
  typeof value.summary === "string" &&
  value.summary.trim() !== "" &&
  (value.hidden === undefined || typeof value.hidden === "boolean") &&
  (value.aliases === undefined || (Array.isArray(value.aliases) && value.aliases.every(isAlias))) &&
  (value.topLevelAlias === undefined ||
    typeof value.topLevelAlias === "boolean" ||
    (Array.isArray(value.topLevelAlias)
      ? value.topLevelAlias.every(isAlias)
      : isAlias(value.topLevelAlias))) &&
  (value.deprecated === undefined || isNotice(value.deprecated));

/** Checks only what command selection and this module's callers read. */
const isManifest = (value: unknown): value is PluginManifest => {
  if (
    !configRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.version !== "string" ||
    value.api !== 4
  )
    return false;
  if (value.contributes === undefined) return true;
  if (!configRecord(value.contributes)) return false;
  const { commands } = value.contributes;
  return (
    commands === undefined ||
    (Array.isArray(commands) &&
      commands.every(isDescriptor) &&
      new Set(commands.map(({ id }) => id)).size === commands.length)
  );
};

const readPackage = async (
  source: PluginManifestSource,
  path: string,
): Promise<PluginManifestEntry | undefined> => {
  try {
    const packageRoot = await realPluginPackageRoot(path);
    const manifest = pluginManifestCandidate(
      JSON.parse(await readFile(join(packageRoot.canonical, "package.json"), "utf8")),
    );
    return isManifest(manifest) ? { manifest, source, packageRoot } : undefined;
  } catch {
    // Dispatch reports a broken package; here it only loses its own commands.
    return undefined;
  }
};

const readDirectory = async (
  source: PluginManifestSource,
  path: string,
  disabled: ReadonlySet<string>,
): Promise<readonly PluginManifestEntry[]> => {
  const registry = await readRawInstalledPluginRegistry(path).catch(() => ({}));
  const plugins = await Promise.all(
    Object.values(registry).map((entry: unknown) =>
      configRecord(entry) &&
      typeof entry.name === "string" &&
      typeof entry.path === "string" &&
      !disabled.has(entry.name)
        ? readPackage(source, entry.path)
        : undefined,
    ),
  );
  return plugins.filter((plugin) => plugin !== undefined);
};

const bundledInputs = ({ id, pluginName }: PluginCommandEntry): PluginCommandInputs | undefined =>
  BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id && row.pluginName === pluginName);

/**
 * Every plugin command dispatch would select, bundled ones included, from manifests alone. A broken
 * registry or package loses only its own commands.
 */
export const readColdPluginCommands = async (input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly paths: PathInputs;
  readonly appRoot?: string;
  readonly disable: readonly string[];
}): Promise<readonly ColdPluginCommand[]> => {
  const paths = resolvableLandoPaths({ ...input.paths, env: input.env }, [
    "userCacheRoot",
    "userDataRoot",
    "systemPluginRoot",
  ]);
  const disabled = new Set(input.disable);
  const bundled = BUNDLED_PLUGIN_MANIFESTS.flatMap((manifest: unknown) =>
    isManifest(manifest) ? [{ manifest, source: "bundled" as const }] : [],
  );
  const installed =
    paths === undefined
      ? []
      : await Promise.all([
          readDirectory("system", paths.systemPluginsDir, disabled),
          readDirectory("user", paths.pluginsDir, disabled),
          ...(input.appRoot === undefined
            ? []
            : [readDirectory("app", join(input.appRoot, ".lando", "plugins"), disabled)]),
        ]);

  const stored = new Map<string, Promise<StoredPluginCommandInputs["commands"] | undefined>>();
  const storedInputs = async (cacheRoot: string, canonicalRoot: string) => {
    const record = await readStoredPluginCommandInputs(cacheRoot, canonicalRoot);
    if (record === undefined) return undefined;
    const implementation = await pluginImplementationIdentity(canonicalRoot).catch(() => undefined);
    return implementation === undefined ? undefined : currentPluginCommandInputs(record, implementation);
  };
  const inputsOf = async (command: PluginCommandEntry): Promise<PluginCommandInputs | undefined> => {
    const root = command.plugin.packageRoot?.canonical;
    if (root === undefined || paths === undefined) return bundledInputs(command);
    let commands = stored.get(root);
    if (commands === undefined) {
      commands = storedInputs(paths.roots.userCacheRoot, root);
      stored.set(root, commands);
    }
    return (await commands)?.[command.id];
  };

  const { commands } = selectPluginManifests<PluginManifestEntry>([bundled, ...installed], input.disable);
  return commands.filter(hasNoBuiltInCollision).map((command) => ({
    id: command.id,
    pluginName: command.pluginName,
    source: command.source,
    summary: command.descriptor.summary,
    descriptor: command.descriptor,
    inputs: () => inputsOf(command),
  }));
};
