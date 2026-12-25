import { Schema, Struct } from "effect";
import { GlobalConfig } from "./config.ts";

// Effective public config, explicitly selected so new loader state stays private.
export const GlobalConfigView = Schema.toType(
  Schema.Struct(
    Struct.pick(GlobalConfig.fields, [
      "debugger",
      "userDataRoot",
      "userConfRoot",
      "userCacheRoot",
      "systemPluginRoot",
      "defaultProviderId",
      "defaultFileSyncEngine",
      "defaultRouterService",
      "sshAgent",
      "gpgAgent",
      "defaultSecretStore",
      "serviceDefaults",
      "telemetry",
      "renderer",
      "logLevel",
      "color",
      "allowLoadOutsideRoot",
      "loadMaxFileBytes",
      "loadMaxFilesPerExpression",
      "loadMaxRecursionDepth",
      "network",
      "proxy",
      "router",
      "scanner",
      "mcp",
      "hostProxy",
      "agentEnv",
      "notify",
      "commandAliases",
      "events",
      "hostEvents",
      "tracing",
    ]),
  ),
).annotate({
  identifier: "GlobalConfigView",
  title: "Effective Public Global Config",
  description:
    "Curated effective global settings returned by ConfigService for config view and get; output boundaries redact secrets.",
});
export type GlobalConfigView = typeof GlobalConfigView.Type;
