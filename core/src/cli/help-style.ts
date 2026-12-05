const SGR = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
} as const;

const wrap = (code: string, text: string): string => `${code}${text}${SGR.reset}`;

export const reset = (): string => SGR.reset;
export const bold = (text: string): string => wrap(SGR.bold, text);
export const dim = (text: string): string => wrap(SGR.dim, text);
export const cyan = (text: string): string => wrap(SGR.cyan, text);

export type ShouldStyleHelpInput = {
  readonly isTTY: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly rendererMode: string | undefined;
};

// Keep this predicate local: cold-path help must not import the renderer runtime.
const envDisablesColor = (env: Readonly<Record<string, string | undefined>>): boolean =>
  (env.NO_COLOR !== undefined && env.NO_COLOR !== "") || env.TERM === "dumb";

const envForcesColor = (env: Readonly<Record<string, string | undefined>>): boolean =>
  [env.FORCE_COLOR, env.CLICOLOR_FORCE].some(
    (value) => value !== undefined && value !== "" && value !== "0" && value !== "false",
  );

export const shouldStyleHelp = (input: ShouldStyleHelpInput): boolean => {
  if (envDisablesColor(input.env)) return false;
  if (!input.isTTY && !envForcesColor(input.env)) return false;
  return input.rendererMode === undefined || input.rendererMode === "lando";
};
