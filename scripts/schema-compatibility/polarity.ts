import { JSON_SCHEMA_NAMES } from "../../sdk/src/schema/json-schema.ts";
import type { SchemaPolarity } from "./model.ts";

/**
 * Deliberately small: only surfaces with an unambiguous author/consumer
 * direction are listed. Every other public SDK schema is strict by default.
 */
export const SCHEMA_POLARITY_BY_ID: Readonly<Record<string, SchemaPolarity>> = {
  ...Object.fromEntries(
    JSON_SCHEMA_NAMES.filter((name) => name.endsWith("ServiceConfig")).map((name) => [name, "input"]),
  ),
  AgentEnvConfig: "input",
  AppMountInput: "input",
  CaInput: "input",
  CertsInput: "input",
  CommandSpec: "input",
  ContainerUser: "input",
  EndpointInput: "input",
  GlobalConfig: "input",
  HealthcheckInput: "input",
  InstallationRouterConfig: "input",
  KeymapConfig: "input",
  LandofileShape: "input",
  LogSourceInput: "input",
  McpConfig: "input",
  MountInput: "input",
  NetworkConfig: "input",
  PortablePath: "input",
  ProviderId: "input",
  RouteInput: "input",
  ServiceConfigInput: "input",
  StorageInput: "input",
  AppRemoteEntry: "output",
  AppRemoteMutationResult: "output",
  CheckAppResult: "output",
  ConfigLintResult: "output",
  DestroyAppResult: "output",
  DownloadResult: "output",
  ExecAppResult: "output",
  InfoAppAgentEnv: "output",
  InfoAppHostProxy: "output",
  InfoAppResult: "output",
  LandoEvent: "output",
  LandofileEventsOutcome: "output",
  ProxyApplyResult: "output",
  RebuildAppResult: "output",
  RestartAppResult: "output",
  ShareStopAppResult: "output",
  StartAppResult: "output",
  StopAppResult: "output",
  ToolingResult: "output",
};

export const schemaPolarity = (schemaId: string): SchemaPolarity =>
  SCHEMA_POLARITY_BY_ID[schemaId] ?? "strict";
