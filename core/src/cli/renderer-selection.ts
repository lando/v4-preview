import { LogLevelSelectionError, NotImplementedError, RendererSelectionError } from "@lando/sdk/errors";
import { type GlobalConfig, LOG_LEVELS, type LogLevel, RENDERER_MODES } from "@lando/sdk/schema";

import { readConfigCliGlobals } from "./config-cli-globals";
import { findArgvFlag } from "./invocation-parse";
import { type LandoFlagMatch, matchLandoFlag, scanLandoFlags } from "./lando-flags";

interface DeferredRendererSurface {
  readonly feature: string;
  readonly remediation: string;
}

export const DEFERRED_RENDERER_MODES: ReadonlyMap<string, DeferredRendererSurface> = new Map();

export const DEFERRED_RENDERER_FLAGS: ReadonlyMap<string, DeferredRendererSurface> = new Map(
  (
    [
      ["--expand", "expand"],
      ["--no-expand", "expand"],
      ["--collapse", "collapse"],
      ["--no-collapse", "collapse"],
      ["--tail", "tail"],
      ["--no-tail", "tail"],
    ] as ReadonlyArray<readonly [string, "expand" | "collapse" | "tail"]>
  ).map(([flag, kind]) => {
    if (kind === "tail") {
      return [
        flag,
        {
          feature: "renderer `task.detail` streaming-tail control flag",
          remediation:
            "The TTY `lando` renderer shows a fixed `task.detail` tail. The `--tail` / `--no-tail` control flag is not available; use `--renderer=json` for structured NDJSON or `--renderer=plain` for line-per-event output.",
        },
      ];
    }
    return [
      flag,
      {
        feature: `renderer task tree ${kind} configuration flag`,
        remediation:
          "The TTY `lando` renderer supports default Enter/Esc task-detail expand/collapse keybindings and publishes `task.detail.expand` / `task.detail.collapse` events. User-configurable expand/collapse control flags are not available; use the default keybindings in TTY mode, or `--renderer=json` for structured NDJSON and `--renderer=plain` for non-interactive output.",
      },
    ];
  }) as ReadonlyArray<readonly [string, DeferredRendererSurface]>,
);

const surfaceMessage = (surface: DeferredRendererSurface, prefix: string): string =>
  `${prefix}: ${surface.feature} is not available.`;

export const deferredRendererModeError = (
  value: string,
  source: "flag" | "env" | "config",
): NotImplementedError => {
  const surface = DEFERRED_RENDERER_MODES.get(value);
  if (surface === undefined) {
    throw new Error(`renderer-deferred: no deferred surface registered for mode "${value}"`);
  }
  return new NotImplementedError({
    message: surfaceMessage(surface, `Renderer mode "${value}" from ${source}`),
    commandId: "cli:renderer-selection",
    remediation: surface.remediation,
  });
};

export const deferredRendererFlagError = (flag: string): NotImplementedError => {
  const surface = DEFERRED_RENDERER_FLAGS.get(flag);
  if (surface === undefined) {
    throw new Error(`renderer-deferred: no deferred surface registered for flag "${flag}"`);
  }
  return new NotImplementedError({
    message: surfaceMessage(surface, `Renderer flag ${flag}`),
    commandId: "cli:renderer-selection",
    remediation: surface.remediation,
  });
};

export const findDeferredRendererFlag = (argv: ReadonlyArray<string>): string | undefined =>
  findArgvFlag(argv, (arg, next) => {
    const match = matchLandoFlag(arg, next);
    return match !== undefined && match.flag.role === "reserved" ? match.flag.spelling : undefined;
  });

export const isDeferredRendererMode = (value: string): boolean => DEFERRED_RENDERER_MODES.has(value);

export { RENDERER_MODES };
export type RendererMode = (typeof RENDERER_MODES)[number];
export const DEFAULT_RENDERER_MODE: RendererMode = "lando";
export const RENDERER_ENV_VAR = "LANDO_RENDERER" as const;

const ALLOWED_RENDERER_DISPLAY = RENDERER_MODES.join(", ");
const RENDERER_REMEDIATION = `Use --renderer=<value> where <value> is one of: ${ALLOWED_RENDERER_DISPLAY}.`;

export const isRendererMode = (value: string): value is RendererMode =>
  (RENDERER_MODES as ReadonlyArray<string>).includes(value);

export const validateRendererModeValue = (value: string, source: "flag" | "env" | "config"): RendererMode => {
  if (isDeferredRendererMode(value)) {
    throw deferredRendererModeError(value, source);
  }
  if (isRendererMode(value)) return value;
  throw new RendererSelectionError({
    message: `Unsupported renderer value "${value}" from ${source}. Allowed: ${ALLOWED_RENDERER_DISPLAY}.`,
    value,
    source,
    remediation: RENDERER_REMEDIATION,
  });
};

export const missingRendererValueError = (): RendererSelectionError =>
  new RendererSelectionError({
    message: `--renderer requires a value (one of: ${ALLOWED_RENDERER_DISPLAY}).`,
    value: "",
    source: "flag",
    remediation: RENDERER_REMEDIATION,
  });

const readRendererMode = (value: string): RendererMode | undefined =>
  isRendererMode(value) && !isDeferredRendererMode(value) ? value : undefined;

export interface ExtractRendererFlagResult {
  readonly mode?: RendererMode;
  readonly remainingArgv: ReadonlyArray<string>;
}

export const extractRendererFlag = (argv: ReadonlyArray<string>): ExtractRendererFlagResult => {
  const deferred = findDeferredRendererFlag(argv);
  if (deferred !== undefined) throw deferredRendererFlagError(deferred);
  let mode: RendererMode | undefined;
  const remaining = scanLandoFlags(argv, {
    "--renderer": ({ value, attached }) => {
      if (value === undefined || (attached && value === "")) throw missingRendererValueError();
      mode = validateRendererModeValue(value, "flag");
    },
  });
  return mode === undefined ? { remainingArgv: remaining } : { mode, remainingArgv: remaining };
};

export interface ResolveRendererModeOptions {
  readonly argv?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configValue?: string | undefined;
  readonly defaultMode?: RendererMode;
}

export interface ResolveRendererModeResult {
  readonly mode: RendererMode;
  readonly remainingArgv: ReadonlyArray<string>;
  readonly source: "flag" | "env" | "config" | "default";
}

export const selectRendererMode = (
  flagResult: ExtractRendererFlagResult,
  options: ResolveRendererModeOptions,
  read: (value: string, source: "env" | "config") => RendererMode | undefined = validateRendererModeValue,
): ResolveRendererModeResult => {
  if (flagResult.mode !== undefined) {
    return { mode: flagResult.mode, remainingArgv: flagResult.remainingArgv, source: "flag" };
  }
  const envValue = options.env?.[RENDERER_ENV_VAR];
  if (envValue !== undefined && envValue !== "") {
    const mode = read(envValue, "env");
    if (mode !== undefined) return { mode, remainingArgv: flagResult.remainingArgv, source: "env" };
  }
  const configValue = options.configValue;
  if (configValue !== undefined && isRendererMode(configValue)) {
    const mode = read(configValue, "config");
    if (mode !== undefined) return { mode, remainingArgv: flagResult.remainingArgv, source: "config" };
  }
  return {
    mode: options.defaultMode ?? DEFAULT_RENDERER_MODE,
    remainingArgv: flagResult.remainingArgv,
    source: "default",
  };
};

export const resolveRendererMode = (options: ResolveRendererModeOptions = {}): ResolveRendererModeResult =>
  selectRendererMode(extractRendererFlag(options.argv ?? []), options, validateRendererModeValue);

export interface ApplyDebugRendererFlipInput {
  readonly verbose: boolean;
  readonly renderer: ResolveRendererModeResult;
}

export const applyDebugRendererFlip = (input: ApplyDebugRendererFlipInput): RendererMode =>
  input.verbose && input.renderer.source === "default" ? "verbose" : input.renderer.mode;

export interface ResolveCliRendererModeOptions {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly loadConfigRenderer?: () => Promise<string | undefined>;
}

export const resolveCliRendererMode = async (
  options: ResolveCliRendererModeOptions,
): Promise<ResolveRendererModeResult> => {
  const initial = resolveRendererMode({ argv: options.argv, env: options.env });
  if (initial.source === "flag" || initial.source === "env") return initial;
  const loadRenderer =
    options.loadConfigRenderer ?? (async () => (await readConfigCliGlobals(options.env)).renderer);
  const configValue = await loadRenderer();
  if (configValue !== undefined && configValue !== "") {
    return resolveRendererMode({ argv: options.argv, env: options.env, configValue });
  }
  return initial;
};

/** A lenient renderer selection participates in the diagnostic's shared flag scan. */
export const failureRendererSelection = (options: Omit<ResolveRendererModeOptions, "argv">) => {
  let mode: RendererMode | undefined;
  return {
    read: ({ value }: LandoFlagMatch) => {
      if (value !== undefined) mode = readRendererMode(value) ?? mode;
    },
    resolve: (): RendererMode =>
      selectRendererMode(
        { ...(mode === undefined ? {} : { mode }), remainingArgv: [] },
        options,
        readRendererMode,
      ).mode,
  };
};

export const LOG_LEVEL_ENV_VAR = "LANDO_LOG_LEVEL" as const;
export const DEFAULT_LOG_LEVEL: LogLevel = "none";

const ALLOWED_LOG_LEVEL_DISPLAY = LOG_LEVELS.join(", ");
const LOG_LEVEL_REMEDIATION = `Use --log-level=<value> where <value> is one of: ${ALLOWED_LOG_LEVEL_DISPLAY}.`;

export const isLogLevel = (value: string): value is LogLevel => LOG_LEVELS.some((level) => level === value);

export const validateLogLevelValue = (value: string, source: "flag" | "env" | "config"): LogLevel => {
  if (isLogLevel(value)) return value;
  throw new LogLevelSelectionError({
    message: `Unsupported log level value "${value}" from ${source}. Allowed: ${ALLOWED_LOG_LEVEL_DISPLAY}.`,
    value,
    source,
    remediation: LOG_LEVEL_REMEDIATION,
  });
};

export const missingLogLevelValueError = (): LogLevelSelectionError =>
  new LogLevelSelectionError({
    message: `--log-level requires a value (one of: ${ALLOWED_LOG_LEVEL_DISPLAY}).`,
    value: "",
    source: "flag",
    remediation: LOG_LEVEL_REMEDIATION,
  });

export interface ExtractLogLevelFlagsResult {
  readonly level?: LogLevel;
  readonly debug: boolean;
  readonly verbose: boolean;
  readonly remainingArgv: ReadonlyArray<string>;
}

export const extractLogLevelFlags = (argv: ReadonlyArray<string>): ExtractLogLevelFlagsResult => {
  let level: LogLevel | undefined;
  let debug = false;
  let verbose = false;
  const remaining = scanLandoFlags(argv, {
    "--debug": () => {
      debug = true;
    },
    "--verbose": () => {
      verbose = true;
    },
    "--log-level": (match) => {
      const value = match.value;
      if (value === undefined || (match.attached && value === "")) throw missingLogLevelValueError();
      level = validateLogLevelValue(value, "flag");
    },
  });

  return level === undefined
    ? { debug, verbose, remainingArgv: remaining }
    : { level, debug, verbose, remainingArgv: remaining };
};

export interface ResolveLogLevelOptions {
  readonly argv?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configValue?: string | undefined;
}

export interface ResolveLogLevelResult {
  readonly level: LogLevel;
  readonly verbose: boolean;
  readonly remainingArgv: ReadonlyArray<string>;
  readonly source: "flag" | "env" | "config" | "default";
}

export const selectLogLevel = (
  flagResult: ExtractLogLevelFlagsResult,
  options: Omit<ResolveLogLevelOptions, "argv">,
): ResolveLogLevelResult => {
  const verbose = flagResult.debug || flagResult.verbose;
  if (flagResult.level !== undefined) {
    return { level: flagResult.level, verbose, remainingArgv: flagResult.remainingArgv, source: "flag" };
  }
  if (flagResult.debug) {
    return { level: "debug", verbose, remainingArgv: flagResult.remainingArgv, source: "flag" };
  }
  const envLogLevel = options.env?.[LOG_LEVEL_ENV_VAR];
  if (envLogLevel !== undefined && envLogLevel !== "") {
    return {
      level: validateLogLevelValue(envLogLevel, "env"),
      verbose,
      remainingArgv: flagResult.remainingArgv,
      source: "env",
    };
  }
  const configValue = options.configValue;
  if (configValue !== undefined && isLogLevel(configValue)) {
    return {
      level: validateLogLevelValue(configValue, "config"),
      verbose,
      remainingArgv: flagResult.remainingArgv,
      source: "config",
    };
  }
  return {
    level: DEFAULT_LOG_LEVEL,
    verbose,
    remainingArgv: flagResult.remainingArgv,
    source: verbose ? "flag" : "default",
  };
};

export const resolveLogLevel = (options: ResolveLogLevelOptions = {}): ResolveLogLevelResult =>
  selectLogLevel(extractLogLevelFlags(options.argv ?? []), options);

/** The level routing logs at. The command's own selections report an invalid value later. */
export const routingLogLevel = (options: ResolveLogLevelOptions): LogLevel => {
  try {
    return resolveLogLevel(options).level;
  } catch (error) {
    if (error instanceof LogLevelSelectionError) return DEFAULT_LOG_LEVEL;
    throw error;
  }
};

export interface TraceSelection {
  readonly enabled: boolean;
  readonly display: boolean;
  readonly endpoint?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const parseHeaders = (input: string): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const entry of input.split(",")) {
    const separator = entry.indexOf("=");
    if (separator < 1) continue;
    try {
      const key = decodeURIComponent(entry.slice(0, separator).trim()).trim();
      const value = decodeURIComponent(entry.slice(separator + 1).trim()).trim();
      if (key !== "") headers[key] = value;
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      // Malformed optional exporter headers do not prevent command execution.
    }
  }
  return headers;
};

export const buildTraceSelection = (
  displayFromFlag: boolean,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly config?: GlobalConfig["tracing"];
  } = {},
): TraceSelection => {
  const env = options.env ?? process.env;
  const display = displayFromFlag || env.LANDO_TRACE === "1" || env.LANDO_TRACE === "true";
  const endpoint = options.config?.otlp?.endpoint ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const headers = options.config?.otlp?.headers ?? parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS ?? "");
  return {
    enabled: display || (endpoint !== undefined && endpoint !== ""),
    display,
    ...(endpoint === undefined || endpoint === "" ? {} : { endpoint }),
    headers,
    env,
  };
};

export const resolveTrace = (
  options: {
    readonly argv?: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly config?: GlobalConfig["tracing"];
  } = {},
): TraceSelection & { readonly remainingArgv: ReadonlyArray<string> } => {
  let displayFromFlag = false;
  const remainingArgv = scanLandoFlags(options.argv ?? [], {
    "--trace": () => {
      displayFromFlag = true;
    },
  });
  return {
    ...buildTraceSelection(displayFromFlag, options),
    remainingArgv,
  };
};
