type HostEnvironment = Readonly<Record<string, string | undefined>>;

export const isDumbTerminal = (env: HostEnvironment): boolean => env.TERM === "dumb";

export const hostDisablesColor = (env: HostEnvironment): boolean =>
  (env.NO_COLOR !== undefined && env.NO_COLOR !== "") || isDumbTerminal(env);

/** `FORCE_COLOR` and `CLICOLOR_FORCE` are equivalent host color requests. */
export const hostForcesColor = (env: HostEnvironment): boolean =>
  [env.FORCE_COLOR, env.CLICOLOR_FORCE].some(
    (value) => value !== undefined && value !== "" && value !== "0" && value !== "false",
  );
