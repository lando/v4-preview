import { AsyncLocalStorage } from "node:async_hooks";
import { type ColdConfigSnapshot, type ConfigRequest, acquireColdConfig } from "@lando/paths";
import { configRecord } from "@lando/paths/config-sources";
import type { ColorMode, LogLevel } from "@lando/sdk/schema";

import type { BootstrapLevel } from "./bootstrap.ts";
import { runtimeConfigInputs } from "./config-inputs.ts";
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

export const withCliOutputSelections = <A>(run: () => A, initial?: Partial<CliOutputSelections>): A =>
  outputSelections.run({ ...defaults, ...initial }, run);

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
  "meta:completion",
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

const configuredNotifyCommands = ({
  setting,
}: ReturnType<typeof acquireColdConfig>): ReadonlyArray<string> | undefined => {
  const enabled = setting(["notify", "enabled"]);
  const commands = setting(["notify", "commands"]);
  const notify = setting(["notify"]);
  if (notify._tag === "known" && !configRecord(notify.value)) return undefined;
  if (enabled._tag !== "absent" && !(enabled._tag === "known" && typeof enabled.value === "boolean"))
    return undefined;
  if (commands._tag === "absent") return [];
  if (
    commands._tag !== "known" ||
    !Array.isArray(commands.value) ||
    !commands.value.every((entry) => typeof entry === "string")
  )
    return undefined;
  return enabled._tag === "known" && enabled.value === false ? [] : commands.value;
};

export const resolveEffectiveCliBootstrap = (
  commandId: string,
  declared: BootstrapLevel,
  env: Readonly<Record<string, string | undefined>> = process.env,
  snapshot?: ColdConfigSnapshot,
): BootstrapLevel => {
  try {
    const commands = configuredNotifyCommands(acquireColdConfig({ env, coldConfig: snapshot }));
    // meta:update normally promotes for its default notification, but not when
    // the notification policy cannot be read: keep the declared repair path.
    return commands === undefined ? declared : effectiveBootstrapForCommand(commandId, declared, commands);
  } catch {
    return declared;
  }
};

const telemetryFromSources = (flagEnabled: boolean | undefined, inputs: ConfigRequest): CliTelemetryState => {
  if (flagEnabled !== undefined) return { enabled: flagEnabled, source: "flag" };

  try {
    const { setting } = acquireColdConfig(inputs);
    const enabled = setting(["telemetry", "enabled"]);
    switch (enabled._tag) {
      case "known":
        return { enabled: enabled.value === true, source: enabled.layer.layer === "env" ? "env" : "config" };
      case "ambiguous":
        return { enabled: false, source: "env" };
      case "unreadable":
        return { enabled: false, source: "config" };
      case "absent": {
        const telemetry = setting(["telemetry"]);
        if (telemetry._tag === "known" && !configRecord(telemetry.value))
          return { enabled: false, source: telemetry.layer.layer === "env" ? "env" : "config" };
        return { enabled: true, source: "default" };
      }
    }
  } catch {
    return { enabled: false, source: "config" };
  }
};

/**
 * Plugin names the global config disables (`disablePlugins`), read cold so
 * discovery, help, routing, and execution agree before bootstrap. An
 * unreadable or malformed value disables nothing here; the full global
 * config decode reports the error.
 */
export const normalizeDisablePlugins = (names: readonly unknown[]): readonly string[] => [
  ...new Set(names.flatMap((name) => (typeof name === "string" && name.trim() !== "" ? [name.trim()] : []))),
];

/** `disablePlugins` from an already-acquired cold config, without reacquiring sources. */
export const disablePluginsFromColdConfig = (
  cold: ReturnType<typeof acquireColdConfig>,
): readonly string[] => {
  const setting = cold.setting(["disablePlugins"]);
  return setting._tag === "known" && Array.isArray(setting.value)
    ? normalizeDisablePlugins(setting.value)
    : [];
};

export const disablePluginsFromSources = (inputs: ConfigRequest): readonly string[] => {
  try {
    return disablePluginsFromColdConfig(acquireColdConfig(inputs));
  } catch {
    return [];
  }
};

export const resolveCliTelemetryState = (
  flagEnabled?: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
  coldConfig?: ColdConfigSnapshot,
): CliTelemetryState => telemetryFromSources(flagEnabled, { env, coldConfig });

export const cliRuntimeOptions = <TBootstrap extends BootstrapLevel>(
  options: LandoRuntimeOptions & { readonly bootstrap: TBootstrap },
  env: Readonly<Record<string, string | undefined>> = process.env,
  snapshot?: ColdConfigSnapshot,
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
      : telemetryFromSources(options.telemetry, runtimeConfigInputs(options, env, snapshot)).enabled,
  logLevel: options.logLevel ?? activeLogLevel(),
  renderer: options.renderer ?? activeRendererMode(),
});
