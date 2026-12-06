import { AsyncLocalStorage } from "node:async_hooks";
import { mergeGlobalConfigSources, readGlobalConfigSources } from "@lando/paths/config-sources";
import { envOverlayWithVariables, rejectedEnvSettingAffects } from "@lando/paths/overlay";
import type { ColorMode, LogLevel } from "@lando/sdk/schema";

import type { BootstrapLevel } from "./bootstrap.ts";
import type { LandoRuntimeOptions, LibraryRendererMode } from "./runtime-options.ts";

export type CliTelemetrySource = "flag" | "env" | "config" | "default";

export interface CliTelemetryState {
  readonly enabled: boolean;
  readonly source: CliTelemetrySource;
}

interface CliOutputSelections {
  logLevel: LogLevel;
  rendererMode: LibraryRendererMode;
  /** Unset until the CLI resolves its selections; the IO's own mode applies until then. */
  colorMode: ColorMode | undefined;
}

const defaults: Readonly<CliOutputSelections> = {
  logLevel: "none",
  rendererMode: "lando",
  colorMode: undefined,
};
const baseline = { ...defaults };
const outputSelections = new AsyncLocalStorage<CliOutputSelections>();
const currentOutputSelections = () => outputSelections.getStore() ?? baseline;

export const withCliOutputSelections = <A>(run: () => A): A => outputSelections.run({ ...defaults }, run);

export const activeLogLevel = (): LogLevel => currentOutputSelections().logLevel;
export const setActiveLogLevel = (level: LogLevel): void => {
  currentOutputSelections().logLevel = level;
};

export const activeRendererMode = (): LibraryRendererMode => currentOutputSelections().rendererMode;
export const setActiveRendererMode = (mode: LibraryRendererMode): void => {
  currentOutputSelections().rendererMode = mode;
};

export const activeColorMode = (): ColorMode | undefined => currentOutputSelections().colorMode;
export const setActiveColorMode = (mode: ColorMode): void => {
  currentOutputSelections().colorMode = mode;
};

const DEFAULT_LOWER_TIER_NOTIFY_COMMANDS = new Set(["meta:update"]);

/**
 * Commands whose declared bootstrap level is load-bearing and must never be
 * promoted. `meta:doctor` declares `none` and builds its own runtime so a
 * bootstrap failure is reported rather than fatal; promoting it would rebuild
 * that fallible runtime eagerly and defeat the guarantee.
 */
const BOOTSTRAP_PROMOTION_EXEMPT_COMMANDS = new Set([
  "app:config:describe",
  "meta:global:config:describe",
  "meta:doctor",
  "meta:config",
  "meta:version",
  "meta:shellenv",
  "meta:uninstall",
]);

export const effectiveBootstrapForCommand = (
  commandId: string,
  declared: BootstrapLevel,
  configuredCommands: ReadonlyArray<string>,
): BootstrapLevel => {
  if (BOOTSTRAP_PROMOTION_EXEMPT_COMMANDS.has(commandId)) return declared;
  if (
    declared === "commands" ||
    declared === "tooling" ||
    declared === "provider" ||
    declared === "global" ||
    declared === "scratch" ||
    declared === "app"
  ) {
    return declared;
  }
  return DEFAULT_LOWER_TIER_NOTIFY_COMMANDS.has(commandId) || configuredCommands.includes(commandId)
    ? "commands"
    : declared;
};

const configuredNotifyCommands = (
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> => {
  const config = mergeGlobalConfigSources(
    readGlobalConfigSources({ env, sources: { user: true, env: true } }),
  ).tree;
  const notify = config.notify;
  if (typeof notify !== "object" || notify === null || Array.isArray(notify)) return [];
  if (("enabled" in notify && notify.enabled === false) || !("commands" in notify)) return [];
  if (!Array.isArray(notify.commands)) return [];
  return notify.commands.filter((entry): entry is string => typeof entry === "string");
};

export const resolveEffectiveCliBootstrap = (
  commandId: string,
  declared: BootstrapLevel,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BootstrapLevel => {
  try {
    return effectiveBootstrapForCommand(commandId, declared, configuredNotifyCommands(env));
  } catch {
    return DEFAULT_LOWER_TIER_NOTIFY_COMMANDS.has(commandId) ? "commands" : declared;
  }
};

const telemetryEnabledFromEnvOverlay = (
  env: Readonly<Record<string, string | undefined>>,
): boolean | undefined => {
  const { tree, rejected } = envOverlayWithVariables(env);
  if (rejected.some((setting) => rejectedEnvSettingAffects(setting, ["telemetry", "enabled"]))) return false;
  const telemetry = tree.telemetry;
  if (typeof telemetry !== "object" || telemetry === null || Array.isArray(telemetry)) return undefined;
  const enabled = (telemetry as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

const telemetryEnabledFromConfigFile = (
  env: Readonly<Record<string, string | undefined>>,
): boolean | undefined => {
  const layers = readGlobalConfigSources({ env, sources: { user: true, env: true } });
  // A file Lando could not find or read may hold the opt-out, so telemetry stays off.
  const hidden = layers.some((layer) =>
    layer.layer === "env"
      ? layer.rejected.some((setting) => rejectedEnvSettingAffects(setting, ["userConfRoot"]))
      : "error" in layer && layer.error !== undefined,
  );
  if (hidden) return false;
  const config = mergeGlobalConfigSources(layers.filter((layer) => layer.layer !== "env")).tree;
  const telemetry = config.telemetry;
  if (typeof telemetry !== "object" || telemetry === null || Array.isArray(telemetry)) return undefined;
  const enabled = (telemetry as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

export const resolveCliTelemetryState = (
  flagEnabled?: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CliTelemetryState => {
  if (flagEnabled !== undefined) return { enabled: flagEnabled, source: "flag" };

  const envEnabled = telemetryEnabledFromEnvOverlay(env);
  if (envEnabled !== undefined) return { enabled: envEnabled, source: "env" };

  try {
    const configEnabled = telemetryEnabledFromConfigFile(env);
    if (configEnabled !== undefined) return { enabled: configEnabled, source: "config" };
  } catch {
    return { enabled: true, source: "default" };
  }

  return { enabled: true, source: "default" };
};

export const resolveCliTelemetryEnabled = (): boolean => resolveCliTelemetryState().enabled;

export const cliRuntimeOptions = <TBootstrap extends BootstrapLevel>(
  options: LandoRuntimeOptions & { readonly bootstrap: TBootstrap },
  env: Readonly<Record<string, string | undefined>> = process.env,
): LandoRuntimeOptions & {
  readonly bootstrap: TBootstrap;
  readonly interaction: NonNullable<LandoRuntimeOptions["interaction"]>;
  readonly telemetry: boolean;
} => ({
  ...options,
  interaction: options.interaction ?? "auto",
  telemetry:
    options.bootstrap === "none"
      ? (options.telemetry ?? false)
      : resolveCliTelemetryState(options.telemetry, env).enabled,
  logLevel: options.logLevel ?? activeLogLevel(),
  renderer: options.renderer ?? activeRendererMode(),
});
