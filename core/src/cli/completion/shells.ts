export const COMPLETION_SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

/** Accepted spellings of the `shell` argument. */
export const COMPLETION_SHELL_ARGUMENTS = [...COMPLETION_SHELLS, "pwsh"] as const;

const shellNamed = (name: string | undefined): CompletionShell | undefined =>
  name === "pwsh" ? "powershell" : COMPLETION_SHELLS.find((shell) => shell === name);

/**
 * The shell to print a script for: the requested one, else the user's `$SHELL`, else PowerShell on
 * Windows. Undefined when the name, or the user's own shell, has no completion script.
 */
export const completionShell = (
  requested: string | undefined,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): CompletionShell | undefined => {
  if (requested !== undefined) return shellNamed(requested);
  const name = env.SHELL?.split(/[\\/]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, "");
  return shellNamed(name) ?? (platform === "win32" ? "powershell" : undefined);
};
