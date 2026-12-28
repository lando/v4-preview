/**
 * Global settings the CLI reads before runtime bootstrap, from the Effect-free config-source stack.
 * Cold-safe: the entry's fast paths read it too, then hand the same snapshot to dispatch.
 */

import { type CommandAliasPolicy, commandAliasPolicyFromConfig } from "@lando/engine/commands/alias-policy";
import { type ColdConfigSnapshot, acquireColdConfig } from "@lando/paths";
import {
  type ColdSetting,
  type ConfigLayer,
  type InvalidConfigFile,
  type InvalidConfigRoot,
  type RejectedEnvRoot,
  configRecord,
} from "@lando/paths/config-sources";
import { type RejectedEnvSetting, rejectedEnvSettingAffects } from "@lando/paths/overlay";
import type { GlobalConfig } from "@lando/sdk/schema";

export type ConfigCliGlobals = {
  readonly renderer?: string;
  readonly logLevel?: string;
  readonly color?: string;
  readonly tracing?: GlobalConfig["tracing"];
  /** Global `commandAliases`, which routing, help, and the plugin catalog layer the app's policy over. */
  readonly commandAliases?: CommandAliasPolicy;
  /** Why the global `commandAliases` may not be the ones the user set; config loading fails with it. */
  readonly aliasPolicyFailure?: AliasPolicyFailure;
};

/**
 * A config source that can't be read, so its `commandAliases` are unknown, or `commandAliases`
 * variables the environment overlay refused (with the config file a refusal names).
 */
export type AliasPolicyFailure =
  | { readonly _tag: "unreadable"; readonly error: InvalidConfigFile | InvalidConfigRoot | RejectedEnvRoot }
  | { readonly _tag: "refused"; readonly file: string; readonly settings: ReadonlyArray<RejectedEnvSetting> };

export const readConfigCliGlobals = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
  coldConfig?: ColdConfigSnapshot,
): Promise<ConfigCliGlobals> => {
  const { layers: stack, setting } = acquireColdConfig({ env, coldConfig });
  const known = (path: readonly string[]): unknown => {
    const result = setting(path);
    return result._tag === "known" ? result.value : undefined;
  };
  const renderer = known(["defaultRenderer"]);
  const logLevel = known(["logLevel"]);
  const color = known(["color"]);
  const otlp = known(["tracing", "otlp"]);
  const validOtlp =
    configRecord(otlp) &&
    (otlp.endpoint === undefined || typeof otlp.endpoint === "string") &&
    (otlp.headers === undefined ||
      (configRecord(otlp.headers) &&
        Object.values(otlp.headers).every((value) => typeof value === "string")));
  const headers =
    validOtlp && configRecord(otlp.headers)
      ? Object.fromEntries(
          Object.entries(otlp.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
  const aliases = setting(["commandAliases"]);
  const commandAliases = aliases._tag === "known" ? commandAliasPolicyFromConfig(aliases.value) : undefined;
  const aliasPolicyFailure = commandAliasPolicyFailure(stack, aliases);
  return {
    ...(commandAliases === undefined ? {} : { commandAliases }),
    ...(aliasPolicyFailure === undefined ? {} : { aliasPolicyFailure }),
    ...(typeof renderer === "string" ? { renderer } : {}),
    ...(typeof logLevel === "string" ? { logLevel } : {}),
    ...(typeof color === "string" ? { color } : {}),
    ...(validOtlp
      ? {
          tracing: {
            otlp: {
              ...(typeof otlp.endpoint === "string" ? { endpoint: otlp.endpoint } : {}),
              ...(headers === undefined ? {} : { headers }),
            },
          },
        }
      : {}),
  };
};

/** Why the cold read could not settle `commandAliases`, as config loading would report it. */
const commandAliasPolicyFailure = (
  stack: readonly ConfigLayer[],
  aliases: ColdSetting,
): AliasPolicyFailure | undefined => {
  switch (aliases._tag) {
    case "known":
    case "absent":
      return undefined;
    case "ambiguous": {
      const configFile = stack.find((layer) => layer.layer === "config-file");
      return {
        _tag: "refused",
        file: configFile !== undefined && "file" in configFile ? configFile.file : "",
        settings: stack.flatMap((layer) =>
          layer.layer === "env"
            ? layer.rejected.filter((rejected) => rejectedEnvSettingAffects(rejected, ["commandAliases"]))
            : [],
        ),
      };
    }
    case "unreadable":
      // The highest-precedence source that failed, the one the cold read stopped at.
      for (const layer of stack.toReversed()) {
        if ("error" in layer && layer.error !== undefined) return { _tag: "unreadable", error: layer.error };
        if ("discoveryError" in layer && layer.discoveryError !== undefined)
          return { _tag: "unreadable", error: layer.discoveryError };
      }
      return undefined;
    default:
      return aliases satisfies never;
  }
};
