import { spawn } from "node:child_process";
import { existsSync, writeSync } from "node:fs";
import { win32 } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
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
# Load the security module before the operation, so module autoload does
# not surface as an operation refusal. (The PR #4403 native
# first-operation failures turned out to be spawn ENAMETOOLONG from the
# oversized -EncodedCommand, fixed by the compressed bootstrap in the
# parent; the preload stays as cheap insurance.)
try {
  Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
  Write-WorkerDebugStage 'security-module-loaded'
} catch {
  $moduleErrorType = 'unknown'
  try { $moduleErrorType = $_.Exception.GetType().Name } catch { }
  Write-WorkerDebugStage "security-module-failed error-type=$moduleErrorType"
}
# One-shot: this process performs exactly one operation, carried in
# environment variables, and answers with one JSON line on stdout.
# PowerShell never reads a request from a stream. Every persistent or
# per-connection variant hung in the guide scenario on Windows x64
# (PR #4417 and predecessors): after the parent consumed its own stdin
# pipe to EOF, PowerShell 5.1 reached ReadLine on a stdin pipe, and
# later on a loopback TCP socket, and the request line the parent's
# counters showed flushed never returned, although stdout and stderr
# wiring worked and native tests without stdin consumption passed.
# Environment variables need no read at all, keep the path out of argv
# (process list, command-line length), and the single stdout line is
# the direction that demonstrably works. The tradeoff is a cold
# PowerShell start per operation (about 0.5s observed) instead of a
# persistent worker; correctness first.
$id = [string]$env:LANDO_PRIVATE_FILE_WORKER_ID
$workerWriter = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$workerWriter.AutoFlush = $true
try {
  $operation = [string]$env:LANDO_PRIVATE_FILE_WORKER_OPERATION
  $pathBase64 = [string]$env:LANDO_PRIVATE_FILE_WORKER_PATH_BASE64
  if ([String]::IsNullOrWhiteSpace($id) -or [String]::IsNullOrWhiteSpace($pathBase64)) { throw 'Invalid private file request.' }
  $path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($pathBase64))
  if ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($path)) -cne $pathBase64 -or $path.Contains([char]0) -or [String]::IsNullOrWhiteSpace($path)) { throw 'Invalid private file path encoding.' }
  Write-WorkerDebugStage "request operation=$operation id=$id"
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
  exit 0
} catch {
  # TEMPORARY value-file diagnostic (PR #4295): exception type name only,
  # never the message, which can carry the path. The type name (never the
  # message) travels with the refusal so the parent can name it in its
  # error instead of an opaque rejection.
  $errorType = 'unknown'
  try { $errorType = $_.Exception.GetType().Name } catch { }
  Write-WorkerDebugStage "request-error error-type=$errorType"
  try {
    $workerWriter.WriteLine((@{ id = $id; ok = $false; error = $errorType } | ConvertTo-Json -Compress))
    $workerWriter.Flush()
    Write-WorkerDebugStage "response-written id=$id ok=false"
  } catch { }
  exit 1
}
`.trim();

export interface PrivateFileAccessProcess {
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

export const privateFileAclExecutable = (
  input: PrivateFileAclExecutableInput,
  executableExists: (path: string) => boolean = existsSync,
): string | undefined => {
  if (input.platform !== "win32") return undefined;
  if (input.arch === "arm64") {
    const programFiles = input.env.ProgramFiles ?? input.env.PROGRAMFILES;
    if (programFiles !== undefined && win32.isAbsolute(programFiles)) {
      const pwsh = win32.join(programFiles, ...PWSH_RELATIVE_PATH);
      if (executableExists(pwsh)) return pwsh;
    }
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

const WorkerResponse = Schema.Struct({
  id: Schema.String,
  ok: Schema.Boolean,
  // Script exception type name on refusal; never a message, which can
  // carry the path.
  error: Schema.optionalKey(Schema.String),
});
const decodeResponse = Schema.decodeUnknownSync(WorkerResponse, { onExcessProperty: "error" });

// The worker script travels gzip-compressed inside a small bootstrap,
// never as the whole -EncodedCommand: UTF-16LE base64 of the script alone
// reached 40,824 characters, past the 32,767-character Windows command
// line limit, so uv_spawn failed with ENAMETOOLONG and PowerShell never
// started (PR #4403 native CI, both Windows arches). The compressed
// payload is about 5.4k base64 characters and the encoded bootstrap
// about 15.5k, under half the limit; a worker test pins the total argv
// length so script growth cannot silently cross it again. Feeding the
// script on stdin was rejected because the child's stdin behavior after
// EOF is exactly what this protocol avoids depending on, and a temp .ps1
// would add execution-policy, cleanup, and tamper surface for no gain.
// The bootstrap fails closed: any decode error stops it before the
// operation runs, and the parent sees the process exit.
const workerScriptPayload = gzipSync(Buffer.from(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT, "utf8"), {
  level: 9,
}).toString("base64");
const workerBootstrapScript = [
  "$ErrorActionPreference = 'Stop'",
  `$payload = [Convert]::FromBase64String('${workerScriptPayload}')`,
  "$payloadStream = [IO.MemoryStream]::new($payload)",
  "$gzip = [IO.Compression.GZipStream]::new($payloadStream, [IO.Compression.CompressionMode]::Decompress)",
  "$scriptReader = [IO.StreamReader]::new($gzip, [Text.UTF8Encoding]::new($false))",
  "$workerSource = $scriptReader.ReadToEnd()",
  "$scriptReader.Dispose()",
  "& ([ScriptBlock]::Create($workerSource))",
].join("\n");
const encodedCommand = Buffer.from(workerBootstrapScript, "utf16le").toString("base64");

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

// TEMPORARY value-file diagnostic (see privateFileDebug): classify a worker
// failure by kind and error name only. Messages are never traced; some can
// carry paths or response text. This separates an ok=false refusal, an id
// mismatch, a worker exit, a parse failure, and a deadline in CI, where the
// wrapped PrivateFileAccessError otherwise hides which one happened.
const workerErrorKind = (cause: unknown): string => {
  if (!(cause instanceof Error)) return `kind=non-error name=${typeof cause}`;
  const message = cause.message;
  const kind = message.includes("exited")
    ? "worker-exit"
    : message.includes("answered another")
      ? "id-mismatch"
      : message.includes("rejected")
        ? "rejected"
        : message.includes("protocol limit")
          ? "response-limit"
          : message.includes("stdout is unavailable")
            ? "stdout-unavailable"
            : cause.name === "TimeoutError"
              ? "deadline"
              : cause.name === "SyntaxError"
                ? "parse"
                : "other";
  return `kind=${kind} name=${cause.name}`;
};

export const makePrivateFileAccessWorker = (options: PrivateFileAccessWorkerOptions) => {
  // Every operation is a cold PowerShell start, so every operation gets
  // the cold-start deadline; timeoutMs bounds cleanup waits and, when no
  // cold-start deadline is given, the operation itself.
  const operationTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const coldStartTimeoutMs = options.coldStartTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS;
  let activeChild: PrivateFileAccessProcess | undefined;
  let sequence = 0;
  let queue = Promise.resolve();
  let closed = false;

  const execute = async (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) throw new TypeError("Private file ACL worker is closed.");
    sequence += 1;
    const id = String(sequence);
    let ok: boolean;
    let refusalError: string | undefined;
    // TEMPORARY value-file diagnostic (see privateFileDebug): the heartbeat
    // separates a slow cold start (response eventually lands) from a spawn
    // that never settles, within one scenario timeout window.
    const requestStartedAt = performance.now();
    privateFileDebug("worker-request-start", `operation=${operation} cold=yes`);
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
    let child: PrivateFileAccessProcess | undefined;
    let stderrDrained: Promise<void> | undefined;
    try {
      const result = await withAclDeadline(async () => {
        const executable =
          options.powershellPath ?? win32.join(options.systemRoot, ...POWERSHELL_RELATIVE_PATH);
        // TEMPORARY value-file diagnostic (see privateFileDebug): distinguishes
        // the spawn call itself blocking from the child never answering.
        privateFileDebug("worker-spawn-start");
        // One-shot per operation: the request rides in environment
        // variables, never argv (path privacy, command-line length) and
        // never a stream PowerShell must read. After the parent consumed
        // its own stdin to EOF, PowerShell 5.1 on Windows x64 never
        // returned a request line from a stdin pipe or a loopback socket
        // (PR #4417 and predecessors), while stdout answers arrived; a
        // cold start per operation (about 0.5s observed) is the price of
        // a transport with no read side at all.
        child = options.spawn(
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
            env: {
              ...(win32.basename(executable).toLowerCase() === "powershell.exe"
                ? windowsPowerShellWorkerEnv(options.env, options.systemRoot)
                : options.env),
              LANDO_PRIVATE_FILE_WORKER_ID: id,
              LANDO_PRIVATE_FILE_WORKER_OPERATION: operation,
              LANDO_PRIVATE_FILE_WORKER_PATH_BASE64: Buffer.from(path, "utf16le").toString("base64"),
            },
          },
        );
        // TEMPORARY value-file diagnostic (see privateFileDebug).
        privateFileDebug("worker-spawn-returned");
        privateFileDebug("worker-request-written", `operation=${operation}`);
        activeChild = child;
        // TEMPORARY value-file diagnostic (see privateFileDebug): forward the
        // script's own stderr stage lines so a silent worker localizes to
        // never-started, blocked in the operation, or answered-but-unseen.
        // The whitelist keeps paths and PowerShell error text out of the
        // trace; everything else is drained and discarded as before.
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
              if (/^worker-script-[a-z-]+( [a-z-]+=[\w.-]+)*$/u.test(line)) {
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
        // The answer is the single stdout line; the process then exits.
        // Wait for both so the child is always reaped, and so an ok=true
        // line from a process that then fails is not taken as success.
        const line = await readLine(child.stdout.getReader(), { buffer: "" });
        const exitCode = await child.exited;
        return { line, exitCode };
      }, coldStartTimeoutMs);
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-response",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)}`,
      );
      const response = decodeResponse(JSON.parse(result.line));
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-response-detail",
        `operation=${operation} id=${id} responseId=${response.id} ok=${response.ok}`,
      );
      if (response.id !== id) throw new TypeError("Private file ACL worker answered another request.");
      if (response.ok && result.exitCode !== 0)
        throw new TypeError(`Private file ACL worker exited with ${result.exitCode}.`);
      ok = response.ok;
      refusalError = response.error;
    } catch (cause) {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-request-failed",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)} ${workerErrorKind(cause)}`,
      );
      throw cause;
    } finally {
      clearInterval(heartbeat);
      if (child !== undefined) {
        const spawnedChild = child;
        if (activeChild === spawnedChild) activeChild = undefined;
        if (spawnedChild.exitCode === null) {
          // Deadline, close, or a malformed answer: never leave a
          // PowerShell process behind, and reap it before returning so
          // a later operation never overlaps it.
          // TEMPORARY value-file diagnostic (see privateFileDebug).
          privateFileDebug("worker-close-start", "exited=no");
          spawnedChild.kill();
          await withAclDeadline(
            () => Promise.all([spawnedChild.exited, stderrDrained]),
            operationTimeoutMs,
          ).catch(() => undefined);
          // TEMPORARY value-file diagnostic (see privateFileDebug).
          privateFileDebug("worker-close-end");
        } else {
          await withAclDeadline(() => stderrDrained ?? Promise.resolve(), operationTimeoutMs).catch(
            () => undefined,
          );
        }
      }
    }
    if (!ok) {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug("worker-request-rejected", `operation=${operation} id=${id}`);
      throw new TypeError(
        refusalError === undefined
          ? "Private file ACL worker rejected the request."
          : `Private file ACL worker rejected the request (${refusalError}).`,
      );
    }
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
      // Interrupt the active operation's process; queued operations see
      // the closed flag when their turn comes and never spawn.
      if (activeChild !== undefined && activeChild.exitCode === null) activeChild.kill();
      await queue;
    },
  };
};

/**
 * Spawn the one-shot ACL worker through node:child_process with stdin
 * ignored: the request rides in the environment, the answer is one
 * stdout line, and diagnostics use stderr.
 */
export const childProcessPrivateFileAccessSpawn: PrivateFileAccessSpawn = (command, options) => {
  const [executable, ...args] = command;
  if (executable === undefined) throw new TypeError("Private file ACL worker command is empty.");
  const env = Object.fromEntries(
    Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const child = spawn(executable, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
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
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdout === null || stderr === null) {
    child.kill();
    throw new TypeError("Private file ACL worker stdio pipes are unavailable.");
  }
  return {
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
