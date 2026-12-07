/**
 * Global settings the CLI reads before runtime bootstrap, from the Effect-free config-source stack.
 * Cold-safe: the entry's fast paths read it too, then hand the same snapshot to dispatch.
 */

import { type CommandAliasPolicy, commandAliasPolicyFromConfig } from "@lando/engine/commands/alias-policy";
import { coldSettings, configRecord, readGlobalConfigSources } from "@lando/paths/config-sources";
import type { GlobalConfig } from "@lando/sdk/schema";

export type ConfigCliGlobals = {
  readonly renderer?: string;
  readonly logLevel?: string;
  readonly color?: string;
  readonly tracing?: GlobalConfig["tracing"];
  /** Global `commandAliases`, which routing, help, and the plugin catalog layer the app's policy over. */
  readonly commandAliases?: CommandAliasPolicy;
};

export const readConfigCliGlobals = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ConfigCliGlobals> => {
  const setting = coldSettings(readGlobalConfigSources({ env, sources: { user: true, env: true } }));
  const known = (path: readonly string[]): unknown => {
    const result = setting(path);
    return result._tag === "known" ? result.value : undefined;
  };
  const renderer = known(["renderer"]);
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
  const commandAliases = commandAliasPolicyFromConfig(known(["commandAliases"]));
  return {
    ...(commandAliases === undefined ? {} : { commandAliases }),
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
