/**
 * Global settings the CLI reads before runtime bootstrap, from the Effect-free config-source stack.
 * Cold-safe: the entry's fast paths read it too, then hand the same snapshot to dispatch.
 */
import { commandAliasPolicyFromConfig } from "@lando/engine/commands/alias-policy";
import type { CommandAliasPolicy } from "@lando/engine/commands/ownership";
import { configRecord, mergeGlobalConfigSources, readGlobalConfigSources } from "@lando/paths/config-sources";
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
  const config = mergeGlobalConfigSources(
    readGlobalConfigSources({ env, sources: { user: true, env: true } }),
  ).tree;
  const tracing = config.tracing;
  const otlp = configRecord(tracing) ? tracing.otlp : undefined;
  const headers =
    configRecord(otlp) && configRecord(otlp.headers)
      ? Object.fromEntries(
          Object.entries(otlp.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
  const commandAliases = commandAliasPolicyFromConfig(config.commandAliases);
  return {
    ...(commandAliases === undefined ? {} : { commandAliases }),
    ...(typeof config.renderer === "string" ? { renderer: config.renderer } : {}),
    ...(typeof config.logLevel === "string" ? { logLevel: config.logLevel } : {}),
    ...(typeof config.color === "string" ? { color: config.color } : {}),
    ...(configRecord(otlp)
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
