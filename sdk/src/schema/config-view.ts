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
      "defaultProvider",
      "defaultFileSyncEngine",
      "defaultRouter",
      "sshAgent",
      "gpgAgent",
      "defaultSecretStore",
      "serviceDefaults",
      "telemetry",
      "defaultRenderer",
      "logLevel",
      "color",
      "landofileLoad",
      "tls",
      "outboundProxy",
      "outboundRedirects",
      "registryMirrors",
      "router",
      "scanner",
      "mcp",
      "hostProxy",
      "agentEnv",
      "notify",
      "commandAliases",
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
