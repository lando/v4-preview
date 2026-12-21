const SGR = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
} as const;

const wrap = (code: string, text: string): string => `${code}${text}${SGR.reset}`;

export const reset = (): string => SGR.reset;
export const bold = (text: string): string => wrap(SGR.bold, text);
export const dim = (text: string): string => (text === "" ? "" : wrap(SGR.dim, text));
export const cyan = (text: string): string => wrap(SGR.cyan, text);

const plain = (text: string): string => text;
const plainStyle = { bold: plain, cyan: plain, dim: plain };
const ttyStyle = { bold, cyan, dim };

export type HelpStyle = typeof ttyStyle;
export const helpStyle = (styled: boolean): HelpStyle => (styled ? ttyStyle : plainStyle);

// Cold-path help must not import the SDK or renderer, so this file keeps its
// own copy of the color resolution; a parity test pins it to the renderer's.
export type HelpColorMode = "auto" | "always" | "never";

export const isHelpColorMode = (value: unknown): value is HelpColorMode =>
  value === "auto" || value === "always" || value === "never";

const isForceValue = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value !== "false";

/**
 * `LANDO_COLOR`, then global `color:`, then the host conventions: the first of
 * the two Lando settings present decides, and `auto` defers to the host.
 */
export const helpColorMode = (
  env: Readonly<Record<string, string | undefined>>,
  configColor?: unknown,
): HelpColorMode => {
  const envColor = env.LANDO_COLOR;
  const selected = envColor === undefined || envColor === "" ? configColor : envColor;
  if (isHelpColorMode(selected) && selected !== "auto") return selected;
  if ((env.NO_COLOR !== undefined && env.NO_COLOR !== "") || env.TERM === "dumb") return "never";
  return isForceValue(env.FORCE_COLOR) || isForceValue(env.CLICOLOR_FORCE) ? "always" : "auto";
};

export type ShouldStyleHelpInput = {
  readonly isTTY: boolean;
  readonly colorMode: HelpColorMode;
  readonly rendererMode: string | undefined;
};

export const shouldStyleHelp = (input: ShouldStyleHelpInput): boolean =>
  (input.isTTY || input.colorMode === "always") &&
  input.colorMode !== "never" &&
  (input.rendererMode === undefined || input.rendererMode === "lando");
