type HostEnvironment = Readonly<Record<string, string | undefined>>;

export const isDumbTerminal = (env: HostEnvironment): boolean => env.TERM === "dumb";

export const hostDisablesColor = (env: HostEnvironment): boolean =>
  (env.NO_COLOR !== undefined && env.NO_COLOR !== "") || isDumbTerminal(env);

/** `CLICOLOR_FORCE` is on when the variable is set to any non-empty value. */
export const hostForcesColor = (env: HostEnvironment): boolean =>
  env.CLICOLOR_FORCE !== undefined && env.CLICOLOR_FORCE !== "";
