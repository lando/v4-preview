import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, win32 } from "node:path";
import { type PathInputs, makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { PathEnvironmentError, canRepresentOnPath, isLandoExecutableName } from "@lando/paths/executable";
import { FISH_COMPLETION_STUB, POSIX_COMPLETION_STUB, POWERSHELL_COMPLETION_STUB } from "../completion/stubs";

/** A snippet syntax. `posix` covers sh, bash, zsh, and ksh; `csh` covers csh and tcsh. */
export type ShellenvShell = "posix" | "powershell" | "fish" | "csh";

export const shellenvDataRoot = (inputs: PathInputs = {}): string =>
  resolveLandoRoots(inputs, ["userDataRoot"]).userDataRoot;

export const defaultShellenvShell = (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellenvShell => {
  const shell = env.SHELL?.split(/[\\/]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, "");
  if (platform !== "win32") {
    if (shell === "fish") return "fish";
    return shell === "csh" || shell === "tcsh" ? "csh" : "posix";
  }
  if (/^(?:MINGW(?:32|64)|UCRT64|CLANG64|MSYS)$/u.test(env.MSYSTEM ?? "")) return "posix";
  return shell === "sh" || shell === "bash" || shell === "zsh" ? "posix" : "powershell";
};

/**
 * The syntax of the PATH block setup writes. A file named by `LANDO_SHELL_PROFILE` is read by the
 * shell its name implies, whatever `$SHELL` says: `*.fish` is fish, `.cshrc`, `.tcshrc` and
 * `.login`, alone or with a suffix such as `.cshrc.local`, are csh, and any other file is POSIX.
 * Without the override, `$SHELL` decides.
 */
export const shellProfileShellenvShell = (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellenvShell => {
  const override = env.LANDO_SHELL_PROFILE;
  if (override === undefined || override === "") return defaultShellenvShell(platform, env);
  const name = override.split(/[\\/]/u).at(-1) ?? "";
  if (name.endsWith(".fish")) return "fish";
  return /^\.(?:t?cshrc|login)(?:\..+)?$/u.test(name) ? "csh" : "posix";
};

const posixQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const powerShellQuote = (value: string): string => {
  const quoted = `'${value.replaceAll("'", "''")}'`;
  const ascii = quoted.replace(/\P{ASCII}+/gu, (run) => {
    const units = run
      .split("")
      .map((unit) => `[char]0x${unit.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
    return `' + ${units.join(" + ")} + '`;
  });
  return ascii === quoted ? quoted : `(${ascii})`;
};

const fishQuote = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

// csh and tcsh expand `!` history references inside single quotes, in scripts too.
const cshQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''").replaceAll("!", "\\!").replaceAll("\n", "\\\n")}'`;

export const shellenvActivation = (shell: ShellenvShell, executable: string): string => {
  if (shell === "powershell")
    return `& ${powerShellQuote(executable)} shellenv | Out-String | Invoke-Expression`;
  const path = process.platform === "win32" ? executable.replaceAll("\\", "/") : executable;
  switch (shell) {
    case "fish":
      return `${fishQuote(path)} shellenv | source`;
    case "csh":
      return `eval "\`${cshQuote(path)} shellenv\`"`;
    case "posix":
      return `eval "$(${posixQuote(path)} shellenv)"`;
  }
};

export const normalizeShellenvShell = (
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ShellenvShell => {
  switch (value) {
    case "powershell":
    case "pwsh":
      return "powershell";
    case "posix":
    case "sh":
    case "bash":
    case "zsh":
    case "ksh":
      return "posix";
    case "fish":
      return "fish";
    case "csh":
    case "tcsh":
      return "csh";
    default:
      return defaultShellenvShell(process.platform, env);
  }
};

export const shellenvCurrentExecutablePath = (
  execPath = process.execPath,
  argv: ReadonlyArray<string> = process.argv,
  options?: { readonly standalone?: boolean | undefined },
): string | undefined => {
  const standalone =
    options !== undefined && "standalone" in options
      ? options.standalone
      : typeof Bun.isStandaloneExecutable === "boolean"
        ? Bun.isStandaloneExecutable
        : undefined;
  const compiled = standalone ?? (argv[1]?.includes("$bunfs") === true || argv[1]?.includes("~BUN") === true);
  return compiled ? execPath : undefined;
};

export const shellenvBinDir = (
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  const paths = makeLandoPaths({ userDataRoot, sources: { user: false, env: false } });
  const recorded = recordedExecutable(paths.installRecordFile);
  const executablePlatform = (path: string) => (/^[a-z]:[\\/]|^\\\\|^\/\//iu.test(path) ? "win32" : "linux");
  const current =
    currentExecutablePath !== undefined &&
    isLandoExecutableName(currentExecutablePath, executablePlatform(currentExecutablePath))
      ? currentExecutablePath
      : undefined;
  const executable = recorded ?? current;
  const platform = executablePlatform(executable ?? paths.binDir);
  const directory =
    executable === undefined
      ? paths.binDir
      : platform === "win32"
        ? win32.dirname(executable)
        : dirname(executable);
  if (!canRepresentOnPath(directory, platform)) throw new PathEnvironmentError(directory);
  return directory;
};

const recordedExecutable = (file: string): string | undefined => {
  // PATH discovery is advisory. It must not open the executable or prove ownership.
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
    const record: unknown = JSON.parse(readFileSync(file, "utf8"));
    const data = field(record, "version") === 1 ? field(record, "data") : undefined;
    const target = field(field(data, "executable"), "path");
    const pathApi = process.platform === "win32" ? win32 : { isAbsolute };
    return typeof target === "string" && pathApi.isAbsolute(target) && existsSync(target)
      ? target
      : undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;

export const renderPosixShellenv = (
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  const binDir = shellenvBinDir(userDataRoot, currentExecutablePath);
  const windowsPath = /^[a-z]:/iu.test(binDir) || binDir.startsWith("\\\\") || binDir.startsWith("//");
  const selectedBin = windowsPath ? '"$_lando_shellenv_bin"' : posixQuote(binDir);
  return [
    `export LANDO_USER_DATA_ROOT=${posixQuote(userDataRoot)}`,
    ...(windowsPath
      ? [
          `if command -v cygpath >/dev/null 2>&1 && _lando_shellenv_bin=$(cygpath -u ${posixQuote(binDir)}); then`,
        ]
      : []),
    '_lando_shellenv_tail="${PATH-}"',
    `_lando_shellenv_path=${selectedBin}`,
    "while :; do",
    "  _lando_shellenv_entry=${_lando_shellenv_tail%%:*}",
    `  if [ "$_lando_shellenv_entry" != ${selectedBin} ]; then _lando_shellenv_path="$_lando_shellenv_path:$_lando_shellenv_entry"; fi`,
    '  case "$_lando_shellenv_tail" in *:*) _lando_shellenv_tail=${_lando_shellenv_tail#*:} ;; *) break ;; esac',
    "done",
    'export PATH="$_lando_shellenv_path"',
    "unset _lando_shellenv_tail _lando_shellenv_path _lando_shellenv_entry",
    ...(windowsPath
      ? [
          "else",
          "  printf 'Lando PATH setup needs cygpath to convert this Windows install directory.\\n' >&2",
          "fi",
          "unset _lando_shellenv_bin",
        ]
      : []),
    POSIX_COMPLETION_STUB,
  ].join("\n");
};

export const renderPowerShellShellenv = (
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  const selectedPath = shellenvBinDir(userDataRoot, currentExecutablePath);
  const windowsPath =
    /^[a-z]:/iu.test(selectedPath) || selectedPath.startsWith("\\\\") || selectedPath.startsWith("//");
  const comparison = process.platform === "win32" || windowsPath ? "-ne" : "-cne";
  const binDir = powerShellQuote(selectedPath);
  return `$Env:LANDO_USER_DATA_ROOT = ${powerShellQuote(userDataRoot)}\n$Env:PATH = (@(${binDir}) + @($Env:PATH -split [IO.Path]::PathSeparator | Where-Object { $_ ${comparison} ${binDir} })) -join [IO.Path]::PathSeparator\n${POWERSHELL_COMPLETION_STUB}`;
};

export const renderFishShellenv = (
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  const binDir = fishQuote(shellenvBinDir(userDataRoot, currentExecutablePath));
  return [
    `set -gx LANDO_USER_DATA_ROOT ${fishQuote(userDataRoot)}`,
    `set -l _lando_shellenv_path ${binDir}`,
    "for _lando_shellenv_entry in $PATH",
    `    if test "$_lando_shellenv_entry" != ${binDir}`,
    "        set _lando_shellenv_path $_lando_shellenv_path $_lando_shellenv_entry",
    "    end",
    "end",
    "set -gx PATH $_lando_shellenv_path",
    "set -e _lando_shellenv_path",
    "set -e _lando_shellenv_entry",
    FISH_COMPLETION_STUB,
  ].join("\n");
};

/**
 * Each statement fits one line and ends in `;` because csh joins the lines of a command
 * substitution before `eval` reads them, which rules out a csh loop. The directory is put first
 * unless `:$PATH:` already holds it somewhere, so sourcing never adds a second copy, and no other
 * program runs. tcsh still expands a quoted `*`, `?` or `[` in a `!~` pattern (csh does not), so for a
 * directory holding one the snippet only checks the first entry and may leave a later copy.
 */
export const renderCshShellenv = (
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  const dir = shellenvBinDir(userDataRoot, currentExecutablePath);
  const binDir = cshQuote(dir);
  return [
    `setenv LANDO_USER_DATA_ROOT ${cshQuote(userDataRoot)};`,
    ...(/[*?[]/u.test(dir)
      ? [
          `if ( $#path == 0 ) set path = ( ${binDir} );`,
          `if ( "$path[1]" != ${binDir} ) set path = ( ${binDir} $path:q );`,
        ]
      : [
          // csh keeps its default path without exporting PATH; setting path exports it.
          "if ( ! $?PATH ) set path = ( $path:q );",
          `if ( ":\${PATH}:" !~ *${cshQuote(`:${dir}:`)}* ) set path = ( ${binDir} $path:q );`,
        ]),
  ].join("\n");
};

export const renderShellenv = (
  shell: ShellenvShell = defaultShellenvShell(),
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string => {
  switch (shell) {
    case "powershell":
      return renderPowerShellShellenv(userDataRoot, currentExecutablePath);
    case "fish":
      return renderFishShellenv(userDataRoot, currentExecutablePath);
    case "csh":
      return renderCshShellenv(userDataRoot, currentExecutablePath);
    case "posix":
      return renderPosixShellenv(userDataRoot, currentExecutablePath);
  }
};
