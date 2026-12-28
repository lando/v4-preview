const SECCOMP_OPTION = /^seccomp[:=]/u;

/** The profile that a `security_opt` entry holds as text, which planning puts there. */
export const inlineSeccompProfile = (option: unknown): string | undefined => {
  if (typeof option !== "string" || !SECCOMP_OPTION.test(option)) return undefined;
  const value = option.slice("seccomp=".length);
  return value.startsWith("{") ? value : undefined;
};

/** Podman has no name for the profile it uses on its own, and would look for a file called `builtin`. */
export const namesDefaultSeccompProfile = (option: string): boolean => /^seccomp[:=]builtin$/u.test(option);

/** Podman on Windows runs in a machine that has the drives of the host under `/mnt`. */
export const podmanSeccompOption = (source: string): string =>
  `seccomp=${source.replace(
    /^([A-Za-z]):[\\/](.*)$/su,
    (_path, drive: string, rest: string) => `/mnt/${drive.toLowerCase()}/${rest.replaceAll("\\", "/")}`,
  )}`;
