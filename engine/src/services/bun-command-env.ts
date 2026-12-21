import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteShellPath } from "@lando/paths/shell-quote";

export interface BunCommandRuntime {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly standalone: boolean;
}

const bunCommandRuntime = (): BunCommandRuntime => ({
  platform: process.platform,
  execPath: process.execPath,
  standalone: Bun.isStandaloneExecutable,
});

export const landoLauncher = (target: string, platform: NodeJS.Platform) =>
  commandLauncher("lando", target, platform);

export const commandLauncher = (name: "lando" | "bun", target: string, platform: NodeJS.Platform) =>
  platform === "win32"
    ? {
        name: `${name}.cmd`,
        content: [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          name === "lando" ? 'set "BUN_BE_BUN="' : 'set "BUN_BE_BUN=1"',
          ...(name === "lando" ? ['set "BUN_FEATURE_FLAG_NO_ORPHANS="'] : []),
          `"${target.replaceAll("%", "%%")}" %*`,
          "exit /b %errorlevel%",
          "",
        ].join("\r\n"),
      }
    : {
        name,
        content: `#!/bin/sh\n${name === "lando" ? "unset BUN_BE_BUN BUN_FEATURE_FLAG_NO_ORPHANS" : "export BUN_BE_BUN=1"}\nexec ${quoteShellPath(target)} "$@"\n`,
      };

export const launcherPathEnv = (
  env: Readonly<Record<string, string>>,
  directory: string,
  runtime: { readonly platform: NodeJS.Platform; readonly placement: "prepend" | "append" },
): Record<string, string> => {
  const { key, value } = commandPath(env, runtime.platform);
  const result = { ...env };
  for (const entry of Object.keys(result).filter((entry) => isPathKey(entry, runtime.platform)))
    delete result[entry];
  const separator = runtime.platform === "win32" ? ";" : ":";
  // An empty PATH entry means the cwd, so an empty PATH must not gain a separator.
  result[key] = directory;
  if (value !== "") {
    result[key] =
      runtime.placement === "prepend"
        ? `${directory}${separator}${value}`
        : `${value}${separator}${directory}`;
  }
  return result;
};

const isPathKey = (key: string, platform: NodeJS.Platform): boolean =>
  platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH";

const commandPath = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const callerKey = Object.keys(env).find((key) => isPathKey(key, platform));
  const key = callerKey ?? "PATH";
  return { key, value: env[key] ?? "" };
};

export const createBunCommandEnv = async (
  options: {
    readonly command: "lando" | "bun";
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
    readonly tempRoot?: string;
  },
  runtime: BunCommandRuntime = bunCommandRuntime(),
): Promise<{ readonly env: Record<string, string>; readonly [Symbol.asyncDispose]: () => Promise<void> }> => {
  // A compiled Lando runs a nested `lando` as itself, so a different Lando on PATH, such as Lando 3,
  // never answers for it. Source mode has no single executable and uses the `lando` on PATH.
  const target = runtime.standalone
    ? runtime.execPath
    : options.command === "lando"
      ? (Bun.which("lando", { PATH: commandPath(options.env, runtime.platform).value, cwd: options.cwd }) ??
        undefined)
      : undefined;
  if (target === undefined) return { env: { ...options.env }, [Symbol.asyncDispose]: async () => {} };
  const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "lando-script-bin-"));
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const launcher = commandLauncher(options.command, target, runtime.platform);
    await writeFile(join(directory, launcher.name), launcher.content, { mode: 0o700 });
    return {
      env: launcherPathEnv(options.env, directory, {
        platform: runtime.platform,
        placement: options.command === "lando" ? "prepend" : "append",
      }),
      [Symbol.asyncDispose]: dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
};
