import { PLUGIN_COMMAND_INPUTS_NAMESPACE } from "@lando/engine/plugins/plugin-package-root";
import { CORE_VERSION } from "@lando/engine/version";
import { configRecord } from "@lando/paths/config-sources";
import { sha256Hex } from "@lando/sdk/digest";
import { readJsonState } from "@lando/state-store/read-json";
import type { PluginCommandInputs } from "./plugin-command-projection";

// The one description of the stored file. Shell completion reads through it, so it stays free of Effect.

export const PLUGIN_COMMAND_INPUTS_VERSION = 2;

/** What the commands of one installed package accepted when its files had this identity. */
export interface StoredPluginCommandInputs {
  readonly landoVersion: string;
  /** Canonical package root. */
  readonly root: string;
  readonly identity: string;
  readonly commands: Readonly<Record<string, PluginCommandInputs>>;
}

export const pluginCommandInputsKey = (canonicalRoot: string): string => `${sha256Hex(canonicalRoot)}.json`;

type Check = (value: unknown) => boolean;
const isString: Check = (value) => typeof value === "string";
const isBoolean: Check = (value) => typeof value === "boolean";
const isStrings: Check = (value) => Array.isArray(value) && value.every(isString);
const oneOf =
  (...values: readonly string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);

const sharedChecks: Readonly<Record<string, Check>> = {
  description: isString,
  valueType: oneOf("string", "integer"),
  default: (value) => ["string", "number", "boolean"].includes(typeof value),
  required: isBoolean,
  options: isStrings,
  multiple: isBoolean,
  sensitive: isBoolean,
};
const flagChecks: Readonly<Record<string, Check>> = {
  ...sharedChecks,
  type: oneOf("boolean", "option", "string", "number"),
  parse: (value) => value === true,
};
const argChecks: Readonly<Record<string, Check>> = {
  ...sharedChecks,
  type: oneOf("option", "string"),
  stdio: oneOf("stdin", "stdout"),
};

/** A field no check names was not written by this version, so the record is not trusted. */
const matches = (value: unknown, checks: Readonly<Record<string, Check>>): boolean =>
  configRecord(value) &&
  Object.entries(value).every(([field, entry]) => Object.hasOwn(checks, field) && checks[field]?.(entry));

const everyEntry = (value: unknown, check: Check): boolean =>
  configRecord(value) && Object.values(value).every(check);

const isInputs = (value: unknown): value is PluginCommandInputs =>
  configRecord(value) &&
  everyEntry(value.flags, (flag) => configRecord(flag) && "type" in flag && matches(flag, flagChecks)) &&
  everyEntry(value.args, (arg) => configRecord(arg) && "type" in arg && matches(arg, argChecks)) &&
  (value.strict === undefined || typeof value.strict === "boolean") &&
  (value.streamingMode === undefined || value.streamingMode === "live");

export const isStoredPluginCommandInputs = (value: unknown): value is StoredPluginCommandInputs =>
  configRecord(value) &&
  typeof value.landoVersion === "string" &&
  typeof value.root === "string" &&
  typeof value.identity === "string" &&
  everyEntry(value.commands, isInputs);

/** The commands a record holds for exactly these files and this Lando, or undefined when it is stale. */
export const currentPluginCommandInputs = (
  stored: StoredPluginCommandInputs | null | undefined,
  implementation: { readonly realpath: string; readonly identity: string },
): StoredPluginCommandInputs["commands"] | undefined =>
  stored?.landoVersion === CORE_VERSION &&
  stored.root === implementation.realpath &&
  stored.identity === implementation.identity
    ? stored.commands
    : undefined;

/** Missing, malformed, older, newer, and unreadable files all read as absent. */
export const readStoredPluginCommandInputs = async (
  cacheRoot: string,
  canonicalRoot: string,
): Promise<StoredPluginCommandInputs | undefined> => {
  try {
    const state = await readJsonState(cacheRoot, {
      namespace: PLUGIN_COMMAND_INPUTS_NAMESPACE,
      key: pluginCommandInputsKey(canonicalRoot),
      versions: [PLUGIN_COMMAND_INPUTS_VERSION],
    });
    return isStoredPluginCommandInputs(state?.data) ? state.data : undefined;
  } catch {
    return undefined;
  }
};
