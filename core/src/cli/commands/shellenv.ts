import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { type PathInputs, makeLandoPaths, resolveLandoRoots } from "@lando/paths";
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

const powerShellQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const fishQuote = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

// csh and tcsh expand `!` history references inside single quotes, in scripts too.
const cshQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''").replaceAll("!", "\\!").replaceAll("\n", "\\\n")}'`;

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

// Cold-path counterpart of the engine schema/error; parity is pinned in shellenv.test.ts.
export class ShellenvInstallRecordError extends Error {
  readonly _tag = "InstallRecordError";
  readonly remediation =
    "Check the install record and executable permissions; rerun the Lando 4 installer to repair the record. Do not adopt an unrecognized executable.";

  constructor(
    readonly reason: "invalid-json" | "schema" | "unsupported-version" | "not-regular-file" | "io",
    readonly file: string,
    readonly detail: string,
  ) {
    super(detail);
    this.name = this._tag;
    this.message = `${detail} ${this.remediation}`;
  }
}

const objectValue = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKeys = (value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key));
const sha256Value = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// The candidate an interrupted self-update published before refreshing the
// record (#2090); ownership accepts it alongside the installed executable.
const pendingValue = (
  value: unknown,
): value is { readonly sha256: string; readonly size: number; readonly releaseVersion: string } =>
  objectValue(value) &&
  onlyKeys(value, ["sha256", "size", "releaseVersion"]) &&
  sha256Value(value.sha256) &&
  typeof value.size === "number" &&
  Number.isInteger(value.size) &&
  value.size >= 0 &&
  typeof value.releaseVersion === "string";

const parseExecutable = (json: string, file: string) => {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ShellenvInstallRecordError("invalid-json", file, "Install record is not valid JSON.");
  }
  if (objectValue(value) && "version" in value && value.version !== 1) {
    throw new ShellenvInstallRecordError(
      "unsupported-version",
      file,
      "Only install record version 1 is supported.",
    );
  }
  const data = objectValue(value) ? value.data : undefined;
  const executable = objectValue(data) ? data.executable : undefined;
  if (
    !objectValue(value) ||
    value.version !== 1 ||
    !onlyKeys(value, ["version", "data"]) ||
    !objectValue(data) ||
    !onlyKeys(data, ["executable", "shellProfiles"]) ||
    !Array.isArray(data.shellProfiles) ||
    !data.shellProfiles.every(
      (profile: unknown) =>
        objectValue(profile) &&
        onlyKeys(profile, ["path", "blockSha256"]) &&
        typeof profile.path === "string" &&
        sha256Value(profile.blockSha256),
    ) ||
    !objectValue(executable) ||
    !onlyKeys(executable, ["path", "sha256", "size", "channel", "platform", "releaseVersion", "pending"]) ||
    typeof executable.path !== "string" ||
    !sha256Value(executable.sha256) ||
    typeof executable.size !== "number" ||
    !Number.isInteger(executable.size) ||
    executable.size < 0 ||
    typeof executable.channel !== "string" ||
    typeof executable.platform !== "string" ||
    ("releaseVersion" in executable && typeof executable.releaseVersion !== "string") ||
    ("pending" in executable && !pendingValue(executable.pending))
  ) {
    throw new ShellenvInstallRecordError(
      "schema",
      file,
      "Install record does not match the version 1 schema.",
    );
  }
  const pending = "pending" in executable ? executable.pending : undefined;
  return {
    path: executable.path,
    sha256: executable.sha256,
    size: executable.size,
    ...(pendingValue(pending) ? { pending: { sha256: pending.sha256, size: pending.size } } : {}),
  };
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
  const file = paths.installRecordFile;
  try {
    const recordStat = lstatSync(file, { throwIfNoEntry: false });
    if (recordStat === undefined) {
      // PATH discovery does not grant update/uninstall ownership or write an install record.
      if (currentExecutablePath === undefined) return paths.binDir;
      return /^[a-z]:/iu.test(currentExecutablePath) || currentExecutablePath.startsWith("\\\\")
        ? win32.dirname(currentExecutablePath)
        : dirname(currentExecutablePath);
    }
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || recordStat.isDirectory()) {
      throw new ShellenvInstallRecordError(
        "not-regular-file",
        file,
        "Install record must be a regular file.",
      );
    }
    const executable = parseExecutable(readFileSync(file, "utf8"), file);
    const target = executable.path;
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.isDirectory()) {
      throw new ShellenvInstallRecordError(
        "not-regular-file",
        file,
        "Executable ownership failed: not-regular-file.",
      );
    }
    const digest = createHash("sha256").update(readFileSync(target)).digest("hex");
    const candidates = executable.pending === undefined ? [executable] : [executable, executable.pending];
    if (!candidates.some((candidate) => candidate.sha256 === digest && candidate.size === stat.size)) {
      const reason = candidates.some((candidate) => candidate.sha256 === digest)
        ? "size-mismatch"
        : "digest-mismatch";
      throw new ShellenvInstallRecordError("schema", file, `Executable ownership failed: ${reason}.`);
    }
    return dirname(executable.path);
  } catch (error) {
    if (error instanceof ShellenvInstallRecordError) throw error;
    if (!(error instanceof Error)) throw error;
    throw new ShellenvInstallRecordError("io", file, "Cannot read install record or installed executable.");
  }
};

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
