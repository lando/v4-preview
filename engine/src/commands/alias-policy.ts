import { configRecord } from "@lando/paths/config-sources";
import type { CommandAliasPolicy } from "./ownership.ts";

/**
 * Layer `upper` (an app's `commandAliases`) over `lower` (the global one) with the Landofile layer-merge
 * rules for this key: `enabled` overrides, `custom` merges per alias, and `disabled` replaces the inherited
 * list wholesale, so an app's `disabled: []` clears it. An absent field inherits. The result names the
 * `custom` aliases the global layer supplies, which may bind only built-in and plugin commands. Pure and
 * import-free at runtime, because cold routing and help merge here before asking the resolver.
 */
export const mergeCommandAliasPolicies = (
  lower: CommandAliasPolicy | undefined,
  upper: CommandAliasPolicy | undefined,
): CommandAliasPolicy | undefined => {
  if (lower === undefined) return upper;
  const enabled = upper?.enabled ?? lower.enabled;
  const disabled = upper?.disabled ?? lower.disabled;
  const custom =
    lower.custom === undefined || upper?.custom === undefined
      ? (upper?.custom ?? lower.custom)
      : { ...lower.custom, ...upper.custom };
  const globalCustom = Object.keys(lower.custom ?? {}).filter(
    (alias) => !Object.hasOwn(upper?.custom ?? {}, alias),
  );
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(disabled === undefined ? {} : { disabled }),
    ...(custom === undefined ? {} : { custom }),
    ...(globalCustom.length === 0 ? {} : { globalCustom }),
  };
};

/**
 * The alias policy in an undecoded global config tree, for callers that run before config decoding.
 * A malformed field is left out: `lando config validate` reports it, and routing must not guess.
 */
export const commandAliasPolicyFromConfig = (value: unknown): CommandAliasPolicy | undefined => {
  if (!configRecord(value)) return undefined;
  const { enabled, disabled, custom } = value;
  const validDisabled =
    Array.isArray(disabled) && disabled.every((token): token is string => typeof token === "string");
  const customEntries = configRecord(custom) ? Object.entries(custom) : [];
  const validCustom =
    configRecord(custom) &&
    customEntries.every((entry): entry is [string, string] => typeof entry[1] === "string");
  return {
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(validDisabled ? { disabled } : {}),
    ...(validCustom ? { custom: Object.fromEntries(customEntries) } : {}),
  };
};
