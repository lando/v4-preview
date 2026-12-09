import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { type PathInputs, makeLandoPaths, resolveLandoRoots } from "@lando/paths";

export type ShellenvShell = "posix" | "powershell";

export const shellenvDataRoot = (inputs: PathInputs = {}): string =>
  resolveLandoRoots(inputs, ["userDataRoot"]).userDataRoot;

export const defaultShellenvShell = (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellenvShell => {
  if (platform !== "win32") return "posix";
  if (/^(?:MINGW(?:32|64)|UCRT64|CLANG64|MSYS)$/u.test(env.MSYSTEM ?? "")) return "posix";
  const shell = env.SHELL?.split(/[\\/]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, "");
  return shell === "sh" || shell === "bash" || shell === "zsh" ? "posix" : "powershell";
};

const posixQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const powerShellQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export const normalizeShellenvShell = (value: string | undefined): ShellenvShell => {
  switch (value) {
    case "powershell":
    case "pwsh":
      return "powershell";
    case "posix":
      return "posix";
    default:
      return defaultShellenvShell();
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
    !onlyKeys(executable, ["path", "sha256", "size", "channel", "platform", "releaseVersion"]) ||
    typeof executable.path !== "string" ||
    !sha256Value(executable.sha256) ||
    typeof executable.size !== "number" ||
    !Number.isInteger(executable.size) ||
    executable.size < 0 ||
    typeof executable.channel !== "string" ||
    typeof executable.platform !== "string" ||
    ("releaseVersion" in executable && typeof executable.releaseVersion !== "string")
  ) {
    throw new ShellenvInstallRecordError(
      "schema",
      file,
      "Install record does not match the version 1 schema.",
    );
  }
  return { path: executable.path, sha256: executable.sha256, size: executable.size };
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
    if (digest !== executable.sha256) {
      throw new ShellenvInstallRecordError("schema", file, "Executable ownership failed: digest-mismatch.");
    }
    if (stat.size !== executable.size) {
      throw new ShellenvInstallRecordError("schema", file, "Executable ownership failed: size-mismatch.");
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
  return `$Env:LANDO_USER_DATA_ROOT = ${powerShellQuote(userDataRoot)}\n$Env:PATH = (@(${binDir}) + @($Env:PATH -split [IO.Path]::PathSeparator | Where-Object { $_ ${comparison} ${binDir} })) -join [IO.Path]::PathSeparator`;
};

export const renderShellenv = (
  shell: ShellenvShell = defaultShellenvShell(),
  userDataRoot = shellenvDataRoot(),
  currentExecutablePath = shellenvCurrentExecutablePath(),
): string =>
  shell === "powershell"
    ? renderPowerShellShellenv(userDataRoot, currentExecutablePath)
    : renderPosixShellenv(userDataRoot, currentExecutablePath);
