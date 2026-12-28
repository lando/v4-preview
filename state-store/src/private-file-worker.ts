import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeSync } from "node:fs";
import { connect } from "node:net";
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
# Load the security module before announcing the port, so the first
# operation does not pay module autoload inside its deadline and a load
# failure is staged here rather than surfacing as a first-request refusal.
# (The PR #4403 native first-operation failures turned out to be spawn
# ENAMETOOLONG from the oversized -EncodedCommand, fixed by the compressed
# bootstrap in the parent; the preload stays as cheap insurance.)
try {
  Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
  Write-WorkerDebugStage 'security-module-loaded'
} catch {
  $moduleErrorType = 'unknown'
  try { $moduleErrorType = $_.Exception.GetType().Name } catch { }
  Write-WorkerDebugStage "security-module-failed error-type=$moduleErrorType"
}
# The protocol runs over loopback TCP connections, not the standard
# handles: on Windows x64, PowerShell 5.1 never answered its first request
# after the parent consumed its own stdin pipe to EOF (PR #4295), through
# Bun.spawn and child_process alike and with the redirected handles read
# directly; the script reached ReadLine and the request bytes, written to
# the protocol pipe before PowerShell started, never arrived. Stdout and
# stderr wiring demonstrably worked (stage lines arrived), so the worker
# announces its loopback port on stdout and the parent connects.
#
# One connection per operation, one line per connection. Even over the
# loopback socket, a persistent connection hung in the guide scenario:
# the token line returned from ReadLine and the request line never did,
# although both travelled in a single socket write the parent's counters
# showed flushed (PR #4295 round 17), while native sequential operations
# on one connection passed. So no connection ever asks StreamReader for a
# second line: each operation is the first and only line on a fresh
# connection, a single JSON frame carrying the per-worker token from the
# environment alongside the operation, so another local process that
# finds the port cannot drive ACL operations. A frame with the wrong
# token closes that connection only; the listener stays up for the
# parent. Frames are ASCII JSON (token, ids, operations, base64 paths),
# so UTF-8 without a BOM is exact.
$expectedToken = $env:LANDO_PRIVATE_FILE_WORKER_TOKEN
if ([String]::IsNullOrEmpty($expectedToken)) { return }
$parentPid = 0
[void][int]::TryParse($env:LANDO_PRIVATE_FILE_WORKER_PARENT_PID, [ref]$parentPid)
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = ([Net.IPEndPoint]$listener.LocalEndpoint).Port
$announcer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$announcer.AutoFlush = $true
$announcer.WriteLine([string]$port)
$announcer.Flush()
Write-WorkerDebugStage 'listener-ready'
while ($true) {
  # The listener outlives any one connection, so the parent's death no
  # longer arrives as EOF: poll while accepting and exit when the parent
  # process is gone, rather than orphaning a listening worker. The
  # parent also kills this process on orderly close.
  $accept = $listener.BeginAcceptTcpClient($null, $null)
  while (-not $accept.AsyncWaitHandle.WaitOne(1000)) {
    if ($parentPid -gt 0) {
      try {
        $parentProcess = [Diagnostics.Process]::GetProcessById($parentPid)
        $parentExited = $parentProcess.HasExited
        $parentProcess.Dispose()
        if ($parentExited) { $listener.Stop(); return }
      } catch {
        $listener.Stop()
        return
      }
    }
  }
  $client = $listener.EndAcceptTcpClient($accept)
  Write-WorkerDebugStage 'client-accepted'
  try {
    $client.NoDelay = $true
    $workerStream = $client.GetStream()
    # The line is read through a StreamReader, the reader native Windows
    # tests proved. The raw-chunk reader tried for the guide hang
    # (PR #4295) enforced successfully and then failed every subsequent
    # verify on native Windows, in both MemoryStream-pending and
    # script-scoped-string-pending forms, so it is not coming back; the
    # one-connection-per-operation framing above is what removes the
    # second-ReadLine dependency instead.
    $workerReader = [IO.StreamReader]::new($workerStream, [Text.UTF8Encoding]::new($false), $false, 1024)
    Write-WorkerDebugStage 'reader-open'
    $workerWriter = [IO.StreamWriter]::new($workerStream, [Text.UTF8Encoding]::new($false))
    $workerWriter.AutoFlush = $true
    Write-WorkerDebugStage 'writer-open'
    Write-WorkerDebugStage 'streams-open'
    Write-WorkerDebugStage 'before-readline'
    $line = $workerReader.ReadLine()
    if ($null -eq $line) { Write-WorkerDebugStage 'readline-null'; continue }
    $id = $null
    try {
      $request = $line | ConvertFrom-Json
      $id = [string]$request.id
      Write-WorkerDebugStage "line-received id=$id"
      if ([string]$request.token -cne $expectedToken) {
        Write-WorkerDebugStage 'token-rejected'
        continue
      }
      Write-WorkerDebugStage 'token-accepted'
      $pathBase64 = [string]$request.pathBase64
      $path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($pathBase64))
      if ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($path)) -cne $pathBase64 -or $path.Contains([char]0)) { throw 'Invalid private file path encoding.' }
      $operation = [string]$request.operation
      Write-WorkerDebugStage "request operation=$operation id=$id"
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
      # TEMPORARY value-file diagnostic (PR #4295): exception type name only,
      # never the message, which can carry the path.
      $errorType = 'unknown'
      try { $errorType = $_.Exception.GetType().Name } catch { }
      Write-WorkerDebugStage "request-error error-type=$errorType"
      try {
        # The exception type name (never the message, which can carry the
        # path) travels with the refusal so the parent can name it in its
        # error instead of an opaque rejection.
        $workerWriter.WriteLine((@{ id = $id; ok = $false; error = $errorType } | ConvertTo-Json -Compress))
        $workerWriter.Flush()
        Write-WorkerDebugStage "response-written id=$id ok=false"
      } catch { }
    }
  } catch {
    # A connection-level failure (reset while reading, dispose racing the
    # parent) must not kill the listening worker; the next operation gets
    # a fresh connection. TEMPORARY stage: type name only.
    $connectionErrorType = 'unknown'
    try { $connectionErrorType = $_.Exception.GetType().Name } catch { }
    Write-WorkerDebugStage "connection-error error-type=$connectionErrorType"
  } finally {
    # Shut the send side down before disposing so the response already
    # flushed is followed by a FIN, never a reset that could discard it
    # in the parent's receive buffer.
    try { $client.Client.Shutdown([Net.Sockets.SocketShutdown]::Send) } catch { }
    try { $client.Dispose() } catch { }
  }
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

export const privateFileAclExecutable = (input: PrivateFileAclExecutableInput): string | undefined => {
  if (input.platform !== "win32") return undefined;
  if (input.arch === "arm64") {
    const programFiles = input.env.ProgramFiles ?? input.env.PROGRAMFILES;
    if (programFiles === undefined || !win32.isAbsolute(programFiles)) return undefined;
    return win32.join(programFiles, ...PWSH_RELATIVE_PATH);
  }
  return win32.join(input.systemRoot, ...POWERSHELL_RELATIVE_PATH);
};

/** The established loopback connection to one worker process. */
export interface PrivateFileAccessWorkerConnection {
  readonly write: (data: string, label?: string) => Promise<void>;
  readonly reader: {
    readonly read: () => Promise<{ readonly done: boolean; readonly value: Uint8Array | undefined }>;
  };
  readonly destroy: () => void;
}

export interface PrivateFileAccessWorkerOptions {
  readonly systemRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly spawn: PrivateFileAccessSpawn;
  readonly timeoutMs?: number;
  readonly coldStartTimeoutMs?: number;
  readonly powershellPath?: string;
  /** Connects to the worker's announced loopback port; injectable for tests. */
  readonly connect?: (port: number) => Promise<PrivateFileAccessWorkerConnection>;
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
// listener exists, and the parent sees the process exit.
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
          : message.includes("invalid port")
            ? "invalid-port"
            : message.includes("closed while connecting")
              ? "closed-connecting"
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
  const operationTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const coldStartTimeoutMs = options.coldStartTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS;
  let processHandle: PrivateFileAccessProcess | undefined;
  let workerToken: string | undefined;
  let workerPort: number | undefined;
  let stdoutReader: ByteReader | undefined;
  let activeConnection: PrivateFileAccessWorkerConnection | undefined;
  let stderrDrained: Promise<void> | undefined;
  const stdoutLineState = { buffer: "" };
  let sequence = 0;
  let queue = Promise.resolve();
  let closed = false;

  const closeProcess = async (): Promise<void> => {
    const current = processHandle;
    const currentConnection = activeConnection;
    processHandle = undefined;
    workerToken = undefined;
    workerPort = undefined;
    stdoutReader = undefined;
    activeConnection = undefined;
    stdoutLineState.buffer = "";
    currentConnection?.destroy();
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
    const token = randomBytes(32).toString("hex");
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
        env: {
          ...(win32.basename(executable).toLowerCase() === "powershell.exe"
            ? windowsPowerShellWorkerEnv(options.env, options.systemRoot)
            : options.env),
          // The script refuses a loopback connection unless its single
          // request frame presents this token; environment, never argv, so
          // it stays out of the process list. The parent pid lets the
          // listening script exit instead of orphaning when this process
          // dies without closing the worker.
          LANDO_PRIVATE_FILE_WORKER_TOKEN: token,
          LANDO_PRIVATE_FILE_WORKER_PARENT_PID: String(process.pid),
        },
      },
    );
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-spawn-returned");
    processHandle = child;
    workerToken = token;
    stdoutReader = child.stdout.getReader();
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
    return child;
  };

  // The worker announces its loopback port as the first stdout line and
  // then accepts one connection per operation. Stdout is drained after
  // the announcement so a chatty worker can never block on a full pipe.
  const announcePort = async (child: PrivateFileAccessProcess): Promise<number> => {
    if (workerPort !== undefined) return workerPort;
    const stdout = stdoutReader;
    if (stdout === undefined) throw new TypeError("Private file ACL worker stdout is unavailable.");
    const announced = await Promise.race([
      readLine(stdout, stdoutLineState).then((line) => ({ kind: "port" as const, line })),
      child.exited.then((exitCode) => ({ kind: "exit" as const, exitCode })),
    ]);
    if (announced.kind === "exit")
      throw new TypeError(`Private file ACL worker exited with ${announced.exitCode}.`);
    const port = /^\d+$/u.test(announced.line.trim()) ? Number(announced.line.trim()) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new TypeError("Private file ACL worker announced an invalid port.");
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-port", `port=${port}`);
    void (async () => {
      while (true) {
        const next = await stdout.read();
        if (next.done) return;
      }
    })().catch(() => undefined);
    workerPort = port;
    return port;
  };

  // One connection per operation, carrying one JSON line that presents
  // the token alongside the request. A persistent connection hung in the
  // guide scenario on Windows x64: PowerShell's StreamReader returned
  // the token line and never the request line, although both travelled
  // in a single socket write the parent's counters showed flushed
  // (PR #4295 round 17), while native sequential operations on one
  // connection passed. Making every operation the first and only line
  // on a fresh connection removes the second-ReadLine dependency
  // entirely, for the first operation and every later one; loopback
  // reconnects are cheap next to the ACL work itself.
  const connectForOperation = async (
    child: PrivateFileAccessProcess,
  ): Promise<PrivateFileAccessWorkerConnection> => {
    const port = await announcePort(child);
    const established = await (options.connect ?? connectPrivateFileWorkerSocket)(port);
    if (processHandle !== child) {
      // Closed or replaced while connecting; never leak the socket.
      established.destroy();
      throw new TypeError("Private file ACL worker closed while connecting.");
    }
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-connected", `port=${port}`);
    activeConnection = established;
    return established;
  };

  const execute = async (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) throw new TypeError("Private file ACL worker is closed.");
    const running = processHandle?.exitCode === null ? processHandle : undefined;
    sequence += 1;
    const id = String(sequence);
    let ok: boolean;
    let refusalError: string | undefined;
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
          const token = workerToken;
          if (token === undefined) throw new TypeError("Private file ACL worker stdout is unavailable.");
          const requestLine = `${JSON.stringify({ token, id, operation, pathBase64 })}\n`;
          const established = await connectForOperation(child);
          try {
            await established.write(requestLine, "request");
            // TEMPORARY value-file diagnostic (see privateFileDebug).
            privateFileDebug("worker-request-written", `operation=${operation}`);
            return await Promise.race([
              readLine(established.reader, { buffer: "" }).then((line) => ({
                kind: "response" as const,
                line,
              })),
              child.exited.then((exitCode) => ({ kind: "exit" as const, exitCode })),
            ]);
          } finally {
            if (activeConnection === established) activeConnection = undefined;
            established.destroy();
          }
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
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-response-detail",
        `operation=${operation} id=${id} responseId=${response.id} ok=${response.ok}`,
      );
      if (response.id !== id) throw new TypeError("Private file ACL worker answered another request.");
      ok = response.ok;
      refusalError = response.error;
    } catch (cause) {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-request-failed",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)} ${workerErrorKind(cause)}`,
      );
      await closeProcess();
      throw cause;
    } finally {
      clearInterval(heartbeat);
    }
    // A refusal is an answer: the process stays usable, and starting another takes longer than a probe allows.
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
      await closeProcess();
      await queue;
    },
  };
};

/**
 * Connect to the worker's announced loopback port. The protocol runs over
 * this socket, never the child's standard handles: on Windows x64,
 * PowerShell 5.1 never answered its first request after the parent consumed
 * its own stdin pipe to EOF (PR #4295), through Bun.spawn and
 * child_process alike, with descriptor 0 closed and the standard input
 * handle replaced with NUL; script tracing proved it reached ReadLine on a
 * pipe the request bytes never arrived on, while stdout and stderr wiring
 * worked. A loopback socket the worker listens on itself has no inherited
 * handle to substitute.
 *
 * Keep the socket flowing under this adapter's own data queue rather than
 * handing it to a pull-based web-stream reader: response bytes are
 * buffered as they arrive, the socket is resumed around the write, and
 * the write is traced with the socket's byte counters so CI can
 * distinguish bytes accepted by the parent from bytes the worker
 * actually received (the distinction PR #4295 rounds 13-17 turned on).
 */
const connectPrivateFileWorkerSocket = (port: number): Promise<PrivateFileAccessWorkerConnection> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    const chunks: Uint8Array[] = [];
    const waiters: Array<
      (result: { readonly done: boolean; readonly value: Uint8Array | undefined }) => void
    > = [];
    let queuedBytes = 0;
    let ended = false;
    const wakeReaders = (): void => {
      while (waiters.length > 0 && (chunks.length > 0 || ended)) {
        const waiter = waiters.shift();
        if (waiter === undefined) return;
        const value = chunks.shift();
        if (value !== undefined) queuedBytes -= value.byteLength;
        waiter(value === undefined ? { done: true, value: undefined } : { done: false, value });
      }
    };
    const finishReading = (): void => {
      ended = true;
      wakeReaders();
    };
    socket.on("data", (chunk: Buffer) => {
      // Flowing mode must not turn a broken or hostile worker into an
      // unbounded buffer; protocol responses are far below this cap.
      if (queuedBytes + chunk.byteLength > MAX_RESPONSE_BYTES * 2) {
        chunks.length = 0;
        queuedBytes = 0;
        finishReading();
        socket.destroy();
        return;
      }
      chunks.push(chunk);
      queuedBytes += chunk.byteLength;
      wakeReaders();
    });
    socket.once("end", finishReading);
    socket.once("close", finishReading);
    const onError = (cause: Error): void => reject(cause);
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      // Later socket failures surface through the response reader and the
      // request deadline; an unhandled error would crash the host process.
      socket.on("error", finishReading);
      socket.resume();
      resolve({
        write: (data, label = "request") =>
          new Promise<void>((resolveWrite, rejectWrite) => {
            const bytes = Buffer.byteLength(data);
            const before = socket.bytesWritten;
            socket.resume();
            socket.write(data, (cause) => {
              socket.resume();
              // TEMPORARY value-file diagnostic (see privateFileDebug).
              privateFileDebug(
                "worker-socket-write",
                `label=${label} bytes=${bytes} before=${before} after=${socket.bytesWritten} writable=${socket.writableLength} flowing=${socket.readableFlowing ?? "unknown"} paused=${socket.isPaused() ? "yes" : "no"} error=${cause ? "yes" : "no"}`,
              );
              if (cause) rejectWrite(cause);
              else resolveWrite();
            });
          }),
        reader: {
          read: () =>
            new Promise((resolveRead) => {
              waiters.push(resolveRead);
              wakeReaders();
            }),
        },
        destroy: () => {
          chunks.length = 0;
          queuedBytes = 0;
          finishReading();
          socket.destroy();
        },
      });
    });
  });

/**
 * Spawn the ACL worker through node:child_process with stdin ignored: the
 * protocol connection is the loopback socket above, and only the port
 * announcement (stdout) and diagnostics (stderr) use pipes.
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
