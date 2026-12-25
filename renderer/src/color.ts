import { COLOR_MODES, type ColorMode } from "@lando/sdk/schema";

type HostEnvironment = Readonly<Record<string, string | undefined>>;

export const COLOR_ENV_VAR = "LANDO_COLOR" as const;

export const isColorMode = (value: string | undefined): value is ColorMode =>
  COLOR_MODES.some((mode) => mode === value);

export const isDumbTerminal = (env: HostEnvironment): boolean => env.TERM === "dumb";

const isForceValue = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value !== "false";

/**
 * The host's color conventions: `NO_COLOR` (any non-empty value) or
 * `TERM=dumb` opts out, else `FORCE_COLOR` or `CLICOLOR_FORCE` forces color.
 */
export const hostColorMode = (env: HostEnvironment): ColorMode => {
  if ((env.NO_COLOR !== undefined && env.NO_COLOR !== "") || isDumbTerminal(env)) return "never";
  return isForceValue(env.FORCE_COLOR) || isForceValue(env.CLICOLOR_FORCE) ? "always" : "auto";
};

/**
 * The color mode the environment alone selects: a valid `LANDO_COLOR` other
 * than `auto`, then the host conventions. An unsupported `LANDO_COLOR` is
 * ignored here; the CLI rejects it when it resolves its selections.
 */
export const envColorMode = (env: HostEnvironment): ColorMode => {
  const selected = env[COLOR_ENV_VAR];
  return isColorMode(selected) && selected !== "auto" ? selected : hostColorMode(env);
};
