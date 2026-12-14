import { activeColorMode } from "@lando/engine/runtime/cli-options";
import { COLOR_ENV_VAR, envColorMode, hostColorMode, isColorMode } from "@lando/renderer/color";
import { type RendererIO, withColorMode } from "@lando/renderer/io";
import { ColorSelectionError } from "@lando/sdk/errors";
import { COLOR_MODES, type ColorMode } from "@lando/sdk/schema";

import { scanLandoFlags } from "./lando-flags";

type HostEnv = Readonly<Record<string, string | undefined>>;

const ALLOWED_VALUES_DISPLAY = COLOR_MODES.join(", ");
const REMEDIATION = `Use --color=<value> or ${COLOR_ENV_VAR}=<value> where <value> is one of: ${ALLOWED_VALUES_DISPLAY}.`;

const validate = (value: string, source: "flag" | "env"): ColorMode => {
  if (isColorMode(value)) return value;
  throw new ColorSelectionError({
    message: `Unsupported color value "${value}" from ${source}. Allowed: ${ALLOWED_VALUES_DISPLAY}.`,
    value,
    source,
    remediation: REMEDIATION,
  });
};

export interface ResolveColorModeOptions {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Global `color:`; a value outside {@link COLOR_MODES} is a config issue, not a selection. */
  readonly configValue?: string | undefined;
}

export interface ResolveColorModeResult {
  readonly mode: ColorMode;
  readonly remainingArgv: ReadonlyArray<string>;
}

/**
 * `--color`, then `LANDO_COLOR`, then global `color:`: the first one present
 * decides, and `auto` from any of them defers to the host conventions
 * (`NO_COLOR`, `TERM=dumb`, `FORCE_COLOR`, `CLICOLOR_FORCE`).
 */
export const resolveColorMode = (options: ResolveColorModeOptions): ResolveColorModeResult => {
  let flag: ColorMode | undefined;
  const remainingArgv = scanLandoFlags(options.argv, {
    "--color": (match) => {
      const value = match.value;
      if (value === undefined || (match.attached && value === "")) {
        throw new ColorSelectionError({
          message: `--color requires a value (one of: ${ALLOWED_VALUES_DISPLAY}).`,
          value: "",
          source: "flag",
          remediation: REMEDIATION,
        });
      }
      flag = validate(value, "flag");
    },
  });
  const envValue = options.env[COLOR_ENV_VAR];
  const configValue = isColorMode(options.configValue) ? options.configValue : undefined;
  const selected =
    flag ?? (envValue === undefined || envValue === "" ? configValue : validate(envValue, "env"));
  return {
    mode: selected === undefined || selected === "auto" ? hostColorMode(options.env) : selected,
    remainingArgv,
  };
};

export const invocationColorMode = (
  invocation: { readonly io: Pick<RendererIO, "colorMode">; readonly env: HostEnv } | undefined,
): ColorMode =>
  activeColorMode() ??
  invocation?.io.colorMode ??
  (invocation === undefined ? "auto" : envColorMode(invocation.env));

export const withInvocationColor = (io: RendererIO): RendererIO => {
  const mode = activeColorMode();
  return mode === undefined ? io : withColorMode(io, mode);
};
