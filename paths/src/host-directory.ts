import { realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";

interface HostDirectoryInput {
  readonly requestedCwd: string;
  readonly baseCwd: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** A Windows root-relative path still needs the invocation drive. */
export const hostPathIsAbsolute = (path: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === "win32" ? win32.isAbsolute(path) && win32.parse(path).root.length > 1 : posix.isAbsolute(path);

const qualifyHostPath = (captured: HostDirectoryInput): string => {
  if (captured.platform === "win32") {
    const drive = win32.parse(captured.baseCwd).root;
    const requested = captured.requestedCwd;
    const driveRelative = /^[a-z]:[^\\/]/i.test(requested) || /^[a-z]:$/i.test(requested);
    return driveRelative
      ? `${
          requested.slice(0, 2).toUpperCase() === captured.baseCwd.slice(0, 2).toUpperCase()
            ? captured.baseCwd
            : (captured.env[`=${requested.slice(0, 2).toUpperCase()}`] ?? `${requested.slice(0, 2)}\\`)
        }\\${requested.slice(2)}`
      : /^[\\/](?![\\/])/.test(requested)
        ? `${drive}${requested.slice(1)}`
        : win32.isAbsolute(requested)
          ? requested
          : `${captured.baseCwd}\\${requested}`;
  }
  return captured.requestedCwd.startsWith("/")
    ? captured.requestedCwd
    : `${captured.baseCwd}/${captured.requestedCwd}`;
};

/** Resolve an authored host path without consulting ambient cwd or a drive's ambient directory. */
export const resolveHostPath = (input: HostDirectoryInput): string => {
  if (hostPathIsAbsolute(input.requestedCwd, input.platform)) return input.requestedCwd;
  const path = qualifyHostPath(input);
  return (input.platform === "win32" ? win32 : posix).normalize(path);
};

/** Resolve an existing directory against explicit host context, without consulting process cwd. */
export const resolveHostDirectory = async (
  captured: HostDirectoryInput,
  lookup: (path: string) => Promise<string> = realpath,
): Promise<string> => {
  const anchored = qualifyHostPath(captured);
  if (captured.platform === "win32") return lookup(`${anchored}\\`);
  let prefix = "";
  // Bun realpath lexically erases '..' before traversing symlinks. Directory-form
  // lookups validate every erased prefix, including file/.. and missing/.. .
  for (const component of anchored.split("/").slice(1)) {
    if (component === "..")
      prefix = posix.dirname(await lookup(`${prefix}${prefix.endsWith("/") ? "" : "/"}`));
    else prefix += `/${component}`;
  }
  return lookup(`${prefix}${prefix.endsWith("/") ? "" : "/"}`);
};

/** Invocation cwd is already absolute; resolve its physical directory only when needed. */
export const resolveInvocationDirectory = (cwd: string): Promise<string> => {
  if (!hostPathIsAbsolute(cwd)) return Promise.reject(new Error("Invocation directory must be absolute."));
  return resolveHostDirectory({ requestedCwd: cwd, baseCwd: cwd, platform: process.platform, env: {} });
};
