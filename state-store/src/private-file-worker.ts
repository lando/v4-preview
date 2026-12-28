import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { win32 } from "node:path";
import { Readable } from "node:stream";
import { Schema } from "effect";
import { withAclDeadline } from "./private-file-worker-deadline.ts";

/**
 * TEMPORARY diagnostic tracing for the Windows `set-value-file-stdin` hang
 * (PR #4295), mirroring `valueFileDebug` in core's config-value-file.ts,
 * which state-store cannot import. The hang localized inside the config
 * write mutation, whose first Windows act is this worker through the app
 * mutation lock's verify, so spawn, request, and response stages are traced
 * with a heartbeat while a response is awaited: a slow PowerShell cold
 * start and a deadlocked spawn look identical from outside otherwise.
 * Env-gated, synchronous fd-2 writes, stage names and counts only, never
 * paths. Remove with the core tracing once diagnosed.
 */

// TEMPORARY: `worker` mode emits only the stages around the write mutation
// and ACL worker, so they fit inside the 4096-char CI annotation that
// truncates the scenario's captured stderr; `1` keeps full tracing. The
// exact stages are the ones the guide scenario asserts.
const WORKER_MODE_STAGES = new Set([
  "capture-settled",
  "resolve-stdin-complete",
  "stdin-released",
  "stdin-stdhandle-replaced",
  "mutation-lock-acquired",
  "write-attempt-enter",
  "write-verb-complete",
  "mutation-body-end",
  "write-complete",
  "run-app-config-exit",
  "terminal-commit-end",
]);
const debugStageAllowed = (stage: string): boolean => {
  const mode = process.env.LANDO_VALUE_FILE_DEBUG;
  if (mode === "1") return true;
  if (mode !== "worker") return false;
  return (
    WORKER_MODE_STAGES.has(stage) ||
    stage.startsWith("worker-") ||
    stage.startsWith("lock-") ||
    stage.startsWith("mutation-") ||
    stage.startsWith("stdin-release")
  );
};
export const privateFileDebug = (stage: string, detail = ""): void => {
  if (!debugStageAllowed(stage)) return;
  try {
    writeSync(
      2,
      `[lando-value-file-debug] elapsedMs=${Math.round(performance.now())} stage=${stage}${detail === "" ? "" : ` ${detail}`}\n`,
    );
  } catch {
    // A diagnostic line must never break or hang the command it observes.
  }
};

const POWERSHELL_RELATIVE_PATH = ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"] as const;
const PWSH_RELATIVE_PATH = ["PowerShell", "7", "pwsh.exe"] as const;
const MAX_RESPONSE_BYTES = 4_096;
// A new PowerShell process may need to load the security module before replying.
const DEFAULT_COLD_START_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const windowsPowerShellWorkerEnv = (
  env: Readonly<Record<string, string | undefined>>,
  systemRoot: string,
): Readonly<Record<string, string | undefined>> => {
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toLowerCase() !== "psmodulepath"),
  );
  // PowerShell 5.1 must load its own Security module. A parent pwsh session can
  // prepend PowerShell 7 modules, whose TypeData breaks Set-Acl during autoload.
  childEnv.PSModulePath = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  return childEnv;
};

const aclAssertions = (inheritance: string, read = "Get-Acl -LiteralPath $path") =>
  `
$actual = ${read}
$rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (-not $actual.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'Private file ACL is not exclusive.' }
$actualRule = $rules[0]
if ($actualRule.IdentityReference.Value -ne $sid.Value -or $actualRule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $actualRule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $actualRule.IsInherited -or $actualRule.InheritanceFlags -notin ${inheritance} -or $actualRule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'Private file ACL does not grant exactly FullControl to only the current user.' }
`.trim();

const NO_INHERITANCE = "[Security.AccessControl.InheritanceFlags]::None";
const DIRECTORY_INHERITANCE =
  "$([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit)";
const FILE_ACL_ASSERTIONS = aclAssertions(NO_INHERITANCE, "Read-FileAcl $path");
const DIRECTORY_ACL_ASSERTIONS = aclAssertions(DIRECTORY_INHERITANCE);

const FILE_ACL_OPERATIONS = `
$isCore = $PSVersionTable.PSEdition -eq 'Core'
if ($isCore) { Add-Type -AssemblyName System.IO.FileSystem.AccessControl }
$accessSection = [Security.AccessControl.AccessControlSections]::Access
$specialFile = [IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint
function Read-FileAcl([string]$path) {
  if (([IO.File]::GetAttributes($path) -band $specialFile) -ne 0) {
    return Get-Acl -LiteralPath $path
  }
  if ($isCore) {
    return [IO.FileSystemAclExtensions]::GetAccessControl([IO.FileInfo]::new($path), $accessSection)
  }
  return [IO.File]::GetAccessControl($path, $accessSection)
}
function Test-PrivateDirectory([string]$path) {
  return ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -ne 0
}
# Set-Acl needs SeSecurityPrivilege to replace the ACL of a directory that is already protected.
function Write-DirectoryAcl([string]$path, $acl) {
  if ($isCore) {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($path), $acl)
  } else {
    [IO.Directory]::SetAccessControl($path, $acl)
  }
}
function Write-FileAcl([string]$path, $acl, [IO.FileAttributes]$attributes) {
  if (($attributes -band $specialFile) -ne 0) {
    Set-Acl -LiteralPath $path -AclObject $acl
  } elseif ($isCore) {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($path), $acl)
  } else {
    [IO.File]::SetAccessControl($path, $acl)
  }
}
`.trim();

export const OWNER_ONLY_FILE_ACL_BODY = `
$attributes = [IO.File]::GetAttributes($path)
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
$acl.SetAccessRule($rule)
Write-FileAcl $path $acl $attributes
${FILE_ACL_ASSERTIONS}
`.trim();

export const VERIFY_OWNER_ONLY_FILE_ACL_BODY = FILE_ACL_ASSERTIONS;

/** Directories made private by an earlier Lando grant this user alone too, but new entries do not inherit it. */
const VERIFY_DIRECTORY_ACL_BODY = aclAssertions(`@(${NO_INHERITANCE}, ${DIRECTORY_INHERITANCE})`);
const DIRECTORY_ACL_BODY = `
if (-not (Test-PrivateDirectory $path)) { throw 'Expected a private directory.' }
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, [Security.AccessControl.FileSystemRights]::FullControl, ${DIRECTORY_INHERITANCE}, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
$acl.SetAccessRule($rule)
Write-DirectoryAcl $path $acl
${DIRECTORY_ACL_ASSERTIONS}
`.trim();

export const OWNER_ONLY_FILE_ACL_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
# TEMPORARY value-file diagnostic (PR #4295): stage lines on stderr, forwarded
# by the parent under LANDO_VALUE_FILE_DEBUG=1. Ids only, never paths. The
# error stream is opened first so script-start proves PowerShell itself ran.
$workerDebug = $env:LANDO_VALUE_FILE_DEBUG -eq '1' -or $env:LANDO_VALUE_FILE_DEBUG -eq 'worker'
$workerError = $null
if ($workerDebug) {
  try {
    $workerError = [IO.StreamWriter]::new([Console]::OpenStandardError(), [Text.UTF8Encoding]::new($false))
    $workerError.AutoFlush = $true
  } catch { $workerError = $null }
}
function Write-WorkerDebugStage([string]$stage) {
  if ($null -eq $workerError) { return }
  try { $workerError.WriteLine("worker-script-$stage") } catch { }
}
Write-WorkerDebugStage 'script-start'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
Write-WorkerDebugStage 'identity-done'
${FILE_ACL_OPERATIONS}
Write-WorkerDebugStage 'operations-defined'
# Read and answer over the redirected standard handles directly, not the
# console host's In/Out writers: on Windows x64, PowerShell 5.1 never answered
# its first request after the parent consumed its own stdin pipe to EOF
# (PR #4295), through Bun.spawn and child_process alike, while the pwsh 7
# worker on ARM answered. OpenStandardInput/Output wrap the protocol pipes
# themselves. The frames are
# ASCII JSON (ids, operations, base64 paths), so UTF-8 without a BOM is exact.
$workerReader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false), $false, 1024)
Write-WorkerDebugStage 'reader-open'
$workerWriter = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$workerWriter.AutoFlush = $true
Write-WorkerDebugStage 'writer-open'
Write-WorkerDebugStage 'streams-open'
while ($true) {
  Write-WorkerDebugStage 'before-readline'
  $line = $workerReader.ReadLine()
  if ($null -eq $line) { break }
  $id = $null
  try {
    $request = $line | ConvertFrom-Json
    $id = [string]$request.id
    Write-WorkerDebugStage "line-received id=$id"
    $pathBase64 = [string]$request.pathBase64
    $path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($pathBase64))
    if ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($path)) -cne $pathBase64 -or $path.Contains([char]0)) { throw 'Invalid private file path encoding.' }
    $operation = [string]$request.operation
    if ([String]::IsNullOrWhiteSpace($id) -or [String]::IsNullOrWhiteSpace($path)) { throw 'Invalid private file request.' }
    if ($operation -eq 'enforce-directory' -or ($operation -eq 'enforce' -and (Test-PrivateDirectory $path))) {
      ${DIRECTORY_ACL_BODY}
    } elseif ($operation -eq 'enforce') {
      ${OWNER_ONLY_FILE_ACL_BODY}
    } elseif ($operation -eq 'verify-directory') {
      if (-not (Test-PrivateDirectory $path)) { throw 'Expected a private directory.' }
      ${DIRECTORY_ACL_ASSERTIONS}
    } elseif ($operation -eq 'verify' -and (Test-PrivateDirectory $path)) {
      ${VERIFY_DIRECTORY_ACL_BODY}
    } elseif ($operation -eq 'verify') {
      ${VERIFY_OWNER_ONLY_FILE_ACL_BODY}
    } else {
      throw 'Invalid private file operation.'
    }
    $workerWriter.WriteLine((@{ id = $id; ok = $true } | ConvertTo-Json -Compress))
    $workerWriter.Flush()
    Write-WorkerDebugStage "response-written id=$id ok=true"
  } catch {
    $workerWriter.WriteLine((@{ id = $id; ok = $false } | ConvertTo-Json -Compress))
    $workerWriter.Flush()
    Write-WorkerDebugStage "response-written id=$id ok=false"
  }
}
`.trim();

export interface PrivateFileAccessProcess {
  readonly stdin: {
    readonly write: (data: string | Uint8Array) => number | Promise<number>;
    readonly flush: () => number | Promise<number>;
    readonly end: () => number | Promise<number>;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly kill: () => void;
}

export interface PrivateFileAccessSpawnOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type PrivateFileAccessSpawn = (
  command: ReadonlyArray<string>,
  options: PrivateFileAccessSpawnOptions,
) => PrivateFileAccessProcess;

export interface PrivateFileAclExecutableInput {
  readonly systemRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly arch: string;
  readonly platform: NodeJS.Platform;
}

export const privateFileAclExecutable = (input: PrivateFileAclExecutableInput): string | undefined => {
  if (input.platform !== "win32") return undefined;
  if (input.arch === "arm64") {
    const programFiles = input.env.ProgramFiles ?? input.env.PROGRAMFILES;
    if (programFiles === undefined || !win32.isAbsolute(programFiles)) return undefined;
    return win32.join(programFiles, ...PWSH_RELATIVE_PATH);
  }
  return win32.join(input.systemRoot, ...POWERSHELL_RELATIVE_PATH);
};

export interface PrivateFileAccessWorkerOptions {
  readonly systemRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly spawn: PrivateFileAccessSpawn;
  readonly timeoutMs?: number;
  readonly coldStartTimeoutMs?: number;
  readonly powershellPath?: string;
}

type WorkerOperation = "enforce" | "verify" | "enforce-directory" | "verify-directory";
interface ByteReader {
  readonly read: () => Promise<{ readonly done: boolean; readonly value: Uint8Array | undefined }>;
}

const WorkerResponse = Schema.Struct({ id: Schema.String, ok: Schema.Boolean });
const decodeResponse = Schema.decodeUnknownSync(WorkerResponse, { onExcessProperty: "error" });
const encodedCommand = Buffer.from(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT, "utf16le").toString("base64");

const readLine = async (reader: ByteReader, state: { buffer: string }): Promise<string> => {
  const decoder = new TextDecoder();
  while (true) {
    const newline = state.buffer.indexOf("\n");
    if (newline >= 0) {
      const line = state.buffer.slice(0, newline).replace(/\r$/u, "");
      state.buffer = state.buffer.slice(newline + 1);
      return line;
    }
    const next = await reader.read();
    if (next.done || next.value === undefined) {
      throw new TypeError("Private file ACL worker exited before responding.");
    }
    state.buffer += decoder.decode(next.value, { stream: true });
    if (state.buffer.length > MAX_RESPONSE_BYTES) {
      throw new TypeError("Private file ACL worker response exceeded the protocol limit.");
    }
  }
};

export const makePrivateFileAccessWorker = (options: PrivateFileAccessWorkerOptions) => {
  const operationTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const coldStartTimeoutMs = options.coldStartTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS;
  let processHandle: PrivateFileAccessProcess | undefined;
  let reader: ByteReader | undefined;
  let stderrDrained: Promise<void> | undefined;
  const lineState = { buffer: "" };
  let sequence = 0;
  let queue = Promise.resolve();
  let closed = false;

  const closeProcess = async (): Promise<void> => {
    const current = processHandle;
    processHandle = undefined;
    reader = undefined;
    lineState.buffer = "";
    if (current === undefined) return;
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-close-start", `exited=${current.exitCode === null ? "no" : "yes"}`);
    if (current.exitCode === null) current.kill();
    await withAclDeadline(() => Promise.all([current.exited, stderrDrained]), operationTimeoutMs);
    stderrDrained = undefined;
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-close-end");
  };

  const start = (): PrivateFileAccessProcess => {
    const executable = options.powershellPath ?? win32.join(options.systemRoot, ...POWERSHELL_RELATIVE_PATH);
    // TEMPORARY value-file diagnostic (see privateFileDebug): distinguishes
    // the spawn call itself blocking from the child never answering.
    privateFileDebug("worker-spawn-start");
    const child = options.spawn(
      [
        executable,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodedCommand,
      ],
      {
        env:
          win32.basename(executable).toLowerCase() === "powershell.exe"
            ? windowsPowerShellWorkerEnv(options.env, options.systemRoot)
            : options.env,
      },
    );
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-spawn-returned");
    processHandle = child;
    reader = child.stdout.getReader();
    // TEMPORARY value-file diagnostic (see privateFileDebug): forward the
    // script's own stderr stage lines so a silent worker localizes to
    // never-started, blocked-before-ReadLine, ReadLine-never-returned, or
    // answered-but-unseen. The whitelist keeps paths and PowerShell error
    // text out of the trace; everything else is drained and discarded as
    // before.
    const forwardWorkerStderr =
      options.env.LANDO_VALUE_FILE_DEBUG === "1" || options.env.LANDO_VALUE_FILE_DEBUG === "worker";
    stderrDrained = (async () => {
      const stderr = child.stderr.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const next = await stderr.read();
        if (next.done) return;
        if (!forwardWorkerStderr || next.value === undefined) continue;
        buffer += decoder.decode(next.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/u, "");
          buffer = buffer.slice(newline + 1);
          if (/^worker-script-[a-z-]+( id=[\w-]+)?( ok=(?:true|false))?$/u.test(line)) {
            privateFileDebug("worker-stderr", line);
          }
          newline = buffer.indexOf("\n");
        }
        // Tracing only: never let a chatty worker grow this buffer.
        if (buffer.length > MAX_RESPONSE_BYTES) buffer = "";
      }
    })().then(
      () => undefined,
      () => undefined,
    );
    return child;
  };

  const execute = async (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) throw new TypeError("Private file ACL worker is closed.");
    const running = processHandle?.exitCode === null ? processHandle : undefined;
    sequence += 1;
    const id = String(sequence);
    let ok: boolean;
    // TEMPORARY value-file diagnostic (see privateFileDebug): the heartbeat
    // separates a slow cold start (response eventually lands) from a spawn
    // or write that never settles, within one scenario timeout window.
    const requestStartedAt = performance.now();
    privateFileDebug(
      "worker-request-start",
      `operation=${operation} cold=${running === undefined ? "yes" : "no"}`,
    );
    const heartbeat = setInterval(
      () => {
        privateFileDebug(
          "worker-response-wait",
          `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)}`,
        );
      },
      process.env.LANDO_VALUE_FILE_DEBUG === "worker" ? 5_000 : 2_000,
    );
    heartbeat.unref?.();
    try {
      const pathBase64 = Buffer.from(path, "utf16le").toString("base64");
      const result = await withAclDeadline(
        async () => {
          const child = running ?? start();
          const stdout = reader;
          if (stdout === undefined) throw new TypeError("Private file ACL worker stdout is unavailable.");
          await child.stdin.write(`${JSON.stringify({ id, operation, pathBase64 })}\n`);
          await child.stdin.flush();
          // TEMPORARY value-file diagnostic (see privateFileDebug).
          privateFileDebug("worker-request-written", `operation=${operation}`);
          return Promise.race([
            readLine(stdout, lineState).then((line) => ({ kind: "response" as const, line })),
            child.exited.then((exitCode) => ({ kind: "exit" as const, exitCode })),
          ]);
        },
        running === undefined ? coldStartTimeoutMs : operationTimeoutMs,
      );
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        result.kind === "response" ? "worker-response" : "worker-exit-observed",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)}`,
      );
      if (result.kind === "exit")
        throw new TypeError(`Private file ACL worker exited with ${result.exitCode}.`);
      const response = decodeResponse(JSON.parse(result.line));
      if (response.id !== id) throw new TypeError("Private file ACL worker answered another request.");
      ok = response.ok;
    } catch (cause) {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-request-failed",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)}`,
      );
      await closeProcess();
      throw cause;
    } finally {
      clearInterval(heartbeat);
    }
    // A refusal is an answer: the process stays usable, and starting another takes longer than a probe allows.
    if (!ok) throw new TypeError("Private file ACL worker rejected the request.");
  };

  const run = (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) return Promise.reject(new TypeError("Private file ACL worker is closed."));
    const current = queue.then(() => execute(operation, path));
    queue = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  };

  return {
    enforce: (path: string, kind?: "directory") =>
      run(kind === "directory" ? "enforce-directory" : "enforce", path),
    verify: (path: string, kind?: "directory") =>
      run(kind === "directory" ? "verify-directory" : "verify", path),
    close: async () => {
      closed = true;
      await closeProcess();
      await queue;
    },
  };
};

/**
 * Spawn the ACL worker through node:child_process rather than Bun.spawn.
 * On Windows x64, a Bun.spawn'ed PowerShell 5.1 worker never answered its
 * first request when the parent had consumed its own stdin pipe to EOF
 * (PR #4295): spawn returned, the request write flushed, and no response
 * arrived, even after the parent closed descriptor 0 and replaced the
 * standard input handle with NUL. The same command with stdin untouched
 * (file-sourced value) and the pwsh worker on Windows ARM both answer.
 * child_process wires the child's standard handles through libuv's process
 * spawn, independent of the parent's stdin state, so the protocol pipe is
 * the child's stdin by construction. That alone did not fix the hang
 * either; the worker script now also bypasses [Console]::In/[Console]::Out
 * for the redirected handles directly. The worker stays persistent.
 */
export const childProcessPrivateFileAccessSpawn: PrivateFileAccessSpawn = (command, options) => {
  const [executable, ...args] = command;
  if (executable === undefined) throw new TypeError("Private file ACL worker command is empty.");
  const env = Object.fromEntries(
    Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const child = spawn(executable, args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  // TEMPORARY value-file diagnostic (see privateFileDebug).
  privateFileDebug("worker-spawn-mechanism", "mechanism=child-process");
  let exitCode: number | null = null;
  let resolveExited: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });
  const settleExit = (code: number): void => {
    if (exitCode !== null) return;
    exitCode = code;
    resolveExited(code);
  };
  child.once("exit", (code) => settleExit(code ?? 1));
  // A spawn failure (missing executable) emits error and may never emit
  // exit; settle as a failed exit so requests reject instead of hanging.
  child.once("error", () => settleExit(1));
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) {
    child.kill();
    throw new TypeError("Private file ACL worker stdio pipes are unavailable.");
  }
  // Writes after the worker dies surface through the request deadline and
  // exit race; an unhandled stdin error would crash the host process.
  stdin.on("error", () => undefined);
  return {
    stdin: {
      write: (data) =>
        new Promise<number>((resolve, reject) => {
          stdin.write(data, (cause) => {
            if (cause) reject(cause);
            else resolve(typeof data === "string" ? Buffer.byteLength(data) : data.byteLength);
          });
        }),
      // The write callback fires once the bytes are flushed to the pipe.
      flush: () => 0,
      end: () =>
        new Promise<number>((resolve) => {
          stdin.end(() => resolve(0));
        }),
    },
    stdout: Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(stderr) as ReadableStream<Uint8Array>,
    exited,
    get exitCode() {
      return exitCode;
    },
    kill: () => {
      child.kill();
    },
  };
};
