import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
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
// A new PowerShell process pays its cold start before replying.
const DEFAULT_COLD_START_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const windowsPowerShellWorkerEnv = (
  env: Readonly<Record<string, string | undefined>>,
  systemRoot: string,
): Readonly<Record<string, string | undefined>> => {
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toLowerCase() !== "psmodulepath"),
  );
  // PowerShell 5.1 must not inherit a parent pwsh session's module path:
  // PowerShell 7 modules prepended there break 5.1 module autoload.
  childEnv.PSModulePath = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  return childEnv;
};

const aclAssertions = (inheritance: string, read: string) =>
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
const DIRECTORY_ACL_ASSERTIONS = aclAssertions(DIRECTORY_INHERITANCE, "Read-DirectoryAcl $path");

const FILE_ACL_OPERATIONS = `
$isCore = $PSVersionTable.PSEdition -eq 'Core'
if ($isCore) { Add-Type -AssemblyName System.IO.FileSystem.AccessControl }
$accessSection = [Security.AccessControl.AccessControlSections]::Access
# ACL reads and writes go through .NET, never the ACL cmdlets. In the
# guide scenario on Windows x64 (PR #4455) this script, spawned after
# the parent consumed its stdin pipe to EOF, hung between the security
# module preload and the readiness announcement; the only cmdlet in
# that span was the cmdlet read in the request-directory assertions, the
# same shape as the earlier stream-read hangs in that context, while
# native tests without stdin consumption passed. .NET access-control
# APIs follow reparse points to their target, as the cmdlets did,
# and need no SeSecurityPrivilege to replace an already-protected
# directory ACL, which the write cmdlet did.
function Read-FileAcl([string]$path) {
  if ($isCore) {
    return [IO.FileSystemAclExtensions]::GetAccessControl([IO.FileInfo]::new($path), $accessSection)
  }
  return [IO.File]::GetAccessControl($path, $accessSection)
}
function Read-DirectoryAcl([string]$path) {
  if ($isCore) {
    return [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($path), $accessSection)
  }
  return [IO.Directory]::GetAccessControl($path, $accessSection)
}
function Test-PrivateDirectory([string]$path) {
  return ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::Directory) -ne 0
}
function Write-DirectoryAcl([string]$path, $acl) {
  if ($isCore) {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($path), $acl)
  } else {
    [IO.Directory]::SetAccessControl($path, $acl)
  }
}
function Write-FileAcl([string]$path, $acl) {
  if ($isCore) {
    [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($path), $acl)
  } else {
    [IO.File]::SetAccessControl($path, $acl)
  }
}
`.trim();

export const OWNER_ONLY_FILE_ACL_BODY = `
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)
$acl.SetAccessRule($rule)
Write-FileAcl $path $acl
${FILE_ACL_ASSERTIONS}
`.trim();

export const VERIFY_OWNER_ONLY_FILE_ACL_BODY = FILE_ACL_ASSERTIONS;

/** Directories made private by an earlier Lando grant this user alone too, but new entries do not inherit it. */
const VERIFY_DIRECTORY_ACL_BODY = aclAssertions(
  `@(${NO_INHERITANCE}, ${DIRECTORY_INHERITANCE})`,
  "Read-DirectoryAcl $path",
);
const DIRECTORY_ACL_BODY = `
if (-not (Test-PrivateDirectory $path)) { throw 'Expected a private directory.' }
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, ${DIRECTORY_INHERITANCE}, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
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
# No security-module cmdlets are used anywhere below, so
# there is no security-module preload: ACL work is .NET-only (see
# FILE_ACL_OPERATIONS), which also removes the module autoload from
# the cold-start path.
# Persistent worker: requests arrive as files dropped in a per-worker
# request directory, answers are JSON lines on stdout. PowerShell never
# reads a request from a stream. Every stream variant hung in the guide
# scenario on Windows x64 (PR #4417 and predecessors): after the parent
# consumed its own stdin pipe to EOF, PowerShell 5.1 reached ReadLine on
# a stdin pipe, and later on a loopback TCP socket, and the request line
# the parent's counters showed flushed never returned, although stdout
# and stderr wiring worked and native tests without stdin consumption
# passed. A one-shot process per operation (request in environment
# variables) was correct but too slow: a cold PowerShell start (about
# 0.5s) several times per CLI invocation pushed the Windows guide
# shards past their 30m cap (PR #4429). File drop keeps the persistent
# worker's speed with no read side at all: the parent writes
# request-<seq>.json via temp file plus rename, this loop polls every
# 10ms (about 5ms average added latency per operation), and stdout
# answers are the direction that demonstrably works.
#
# Threat model: the request directory is a random-named directory under
# the user's temp directory; before announcing readiness this script
# enforces the owner-only directory ACL on it, so other users cannot
# drop or read request files. Each request also carries a per-worker
# random token (delivered in the environment, never argv), and files
# without it are deleted unanswered, so a stray or guessed file in the
# directory cannot drive ACL changes. Same-user processes are out of
# scope: they could already change these ACLs themselves. The target
# path travels base64-encoded inside the request file, never argv
# (process list, command-line length).
$requestDir = [string]$env:LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR
$workerToken = [string]$env:LANDO_PRIVATE_FILE_WORKER_TOKEN
$parentPid = 0
[void][int]::TryParse([string]$env:LANDO_PRIVATE_FILE_WORKER_PARENT_PID, [ref]$parentPid)
$workerWriter = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$workerWriter.AutoFlush = $true
if ([String]::IsNullOrWhiteSpace($requestDir) -or [String]::IsNullOrWhiteSpace($workerToken) -or $parentPid -le 0 -or -not [IO.Directory]::Exists($requestDir)) { exit 1 }
try {
  $path = $requestDir
  Write-WorkerDebugStage 'request-dir-acl-start'
  ${DIRECTORY_ACL_BODY}
  Write-WorkerDebugStage 'request-dir-acl-done'
} catch {
  $errorType = 'unknown'
  try { $errorType = $_.Exception.GetType().Name } catch { }
  Write-WorkerDebugStage "request-dir-acl-failed error-type=$errorType"
  exit 1
}
Write-WorkerDebugStage 'ready-write-start'
$workerWriter.WriteLine('{"ready":true}')
$workerWriter.Flush()
Write-WorkerDebugStage 'ready'
$polls = 0
while ($true) {
  if (-not [IO.Directory]::Exists($requestDir)) { exit 0 }
  $polls += 1
  # Orphan guard: if the parent died without closing us, do not linger.
  if (($polls % 100) -eq 0) {
    try { [Diagnostics.Process]::GetProcessById($parentPid).Dispose() } catch { exit 0 }
  }
  $requestFiles = [IO.Directory]::GetFiles($requestDir, 'request-*.json')
  [Array]::Sort($requestFiles)
  if ($requestFiles.Count -eq 0) {
    [Threading.Thread]::Sleep(10)
    continue
  }
  foreach ($requestFile in $requestFiles) {
    $id = ''
    try {
      $requestText = [IO.File]::ReadAllText($requestFile, [Text.UTF8Encoding]::new($false))
      try { [IO.File]::Delete($requestFile) } catch { }
      $request = $requestText | ConvertFrom-Json
      if ([string]$request.token -cne $workerToken) {
        Write-WorkerDebugStage 'request-token-rejected'
        continue
      }
      $id = [string]$request.id
      $operation = [string]$request.operation
      $pathBase64 = [string]$request.pathBase64
      if ($id -notmatch '^[0-9]+$' -or [String]::IsNullOrWhiteSpace($pathBase64)) { throw 'Invalid private file request.' }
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
      $workerWriter.WriteLine('{"id":"' + $id + '","ok":true}')
      $workerWriter.Flush()
      Write-WorkerDebugStage "response-written id=$id ok=true"
    } catch {
      # TEMPORARY value-file diagnostic (PR #4295): exception type name
      # only, never the message, which can carry the path. The type
      # name travels with the refusal so the parent can name it.
      $errorType = 'unknown'
      try { $errorType = $_.Exception.GetType().Name } catch { }
      Write-WorkerDebugStage "request-error error-type=$errorType"
      if (-not [String]::IsNullOrWhiteSpace($id)) {
        try {
          $workerWriter.WriteLine('{"id":"' + $id + '","ok":false,"error":"' + $errorType + '"}')
          $workerWriter.Flush()
          Write-WorkerDebugStage "response-written id=$id ok=false"
        } catch { }
      }
    }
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

interface WorkerHandle {
  readonly child: PrivateFileAccessProcess;
  readonly reader: ByteReader;
  readonly buffer: { buffer: string };
  readonly stderrDrained: Promise<void>;
  readonly requestDir: string;
  readonly token: string;
}

const WorkerReady = Schema.Struct({ ready: Schema.Literal(true) });
const decodeReady = Schema.decodeUnknownSync(WorkerReady, { onExcessProperty: "error" });

export const makePrivateFileAccessWorker = (options: PrivateFileAccessWorkerOptions) => {
  // The first operation pays the PowerShell cold start (security-module
  // preload included); later operations reuse the persistent worker and
  // get the warm deadline. timeoutMs bounds cleanup waits and, when no
  // cold-start deadline is given, the first operation too.
  const operationTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const coldStartTimeoutMs = options.coldStartTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS;
  let handle: WorkerHandle | undefined;
  let sequence = 0;
  let queue = Promise.resolve();
  let closed = false;

  // Kill and reap the worker and remove its request directory. Used on
  // close, on any transport failure (the next operation starts a fresh
  // worker), and when the worker exited between operations. A refusal
  // (ok=false) is not a transport failure and keeps the worker.
  const teardown = async (target: WorkerHandle): Promise<void> => {
    if (handle === target) handle = undefined;
    if (target.child.exitCode === null) {
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug("worker-close-start", "exited=no");
      target.child.kill();
      await withAclDeadline(
        () => Promise.all([target.child.exited, target.stderrDrained]),
        operationTimeoutMs,
      ).catch(() => undefined);
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug("worker-close-end");
    } else {
      await withAclDeadline(() => target.stderrDrained, operationTimeoutMs).catch(() => undefined);
    }
    await rm(target.requestDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const startWorker = async (): Promise<WorkerHandle> => {
    const executable = options.powershellPath ?? win32.join(options.systemRoot, ...POWERSHELL_RELATIVE_PATH);
    // Random-named request directory under the user temp directory; the
    // script enforces the owner-only directory ACL on it before it
    // announces readiness, and each request carries the token below, so
    // other users cannot drop or read requests. Same-user processes are
    // out of scope: they could change these ACLs themselves.
    const requestDir = await mkdtemp(join(tmpdir(), "lando-acl-worker-"));
    const token = randomBytes(32).toString("hex");
    // TEMPORARY value-file diagnostic (see privateFileDebug): distinguishes
    // the spawn call itself blocking from the child never answering.
    privateFileDebug("worker-spawn-start");
    let child: PrivateFileAccessProcess;
    try {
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
            ...Object.fromEntries(
              Object.entries(
                win32.basename(executable).toLowerCase() === "powershell.exe"
                  ? windowsPowerShellWorkerEnv(options.env, options.systemRoot)
                  : options.env,
              ).filter(([key]) => !key.startsWith("LANDO_PRIVATE_FILE_WORKER_")),
            ),
            LANDO_PRIVATE_FILE_WORKER_TOKEN: token,
            LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR: requestDir,
            LANDO_PRIVATE_FILE_WORKER_PARENT_PID: String(process.pid),
          },
        },
      );
    } catch (cause) {
      await rm(requestDir, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-spawn-returned");
    // TEMPORARY value-file diagnostic (see privateFileDebug): forward the
    // script's own stderr stage lines so a silent worker localizes to
    // never-started, blocked in the operation, or answered-but-unseen.
    // The whitelist keeps paths and PowerShell error text out of the
    // trace; everything else is drained and discarded as before.
    const forwardWorkerStderr =
      options.env.LANDO_VALUE_FILE_DEBUG === "1" || options.env.LANDO_VALUE_FILE_DEBUG === "worker";
    const stderrDrained = (async () => {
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
    const started: WorkerHandle = {
      child,
      reader: child.stdout.getReader(),
      buffer: { buffer: "" },
      stderrDrained,
      requestDir,
      token,
    };
    // Publish the handle before awaiting readiness so a deadline or
    // close during cold start can kill this process instead of leaking
    // it; teardown clears it again on failure.
    handle = started;
    try {
      decodeReady(JSON.parse(await readLine(started.reader, started.buffer)));
    } catch (cause) {
      await teardown(started);
      throw cause;
    }
    // TEMPORARY value-file diagnostic (see privateFileDebug).
    privateFileDebug("worker-ready");
    return started;
  };

  const execute = async (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) throw new TypeError("Private file ACL worker is closed.");
    sequence += 1;
    const id = String(sequence);
    const cold = handle === undefined || handle.child.exitCode !== null;
    let ok: boolean;
    let refusalError: string | undefined;
    // TEMPORARY value-file diagnostic (see privateFileDebug): the heartbeat
    // separates a slow cold start (response eventually lands) from a spawn
    // that never settles, within one scenario timeout window.
    const requestStartedAt = performance.now();
    privateFileDebug("worker-request-start", `operation=${operation} cold=${cold ? "yes" : "no"}`);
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
    let active: WorkerHandle | undefined;
    try {
      const line = await withAclDeadline(
        async () => {
          if (handle !== undefined && handle.child.exitCode !== null) await teardown(handle);
          active = handle ?? (await startWorker());
          // File drop: write the request to a temp name and rename it into
          // place, so the polling script only ever reads complete JSON.
          // The path travels base64-encoded inside the file, never argv
          // and never a stream PowerShell must read.
          const requestName = `request-${id.padStart(8, "0")}.json`;
          const tempPath = join(active.requestDir, `${requestName}.tmp-${randomBytes(6).toString("hex")}`);
          await writeFile(
            tempPath,
            JSON.stringify({
              token: active.token,
              id,
              operation,
              pathBase64: Buffer.from(path, "utf16le").toString("base64"),
            }),
            { mode: 0o600 },
          );
          await rename(tempPath, join(active.requestDir, requestName));
          // TEMPORARY value-file diagnostic (see privateFileDebug).
          privateFileDebug("worker-request-written", `operation=${operation}`);
          return readLine(active.reader, active.buffer);
        },
        cold ? coldStartTimeoutMs : operationTimeoutMs,
      );
      // TEMPORARY value-file diagnostic (see privateFileDebug).
      privateFileDebug(
        "worker-response",
        `operation=${operation} waitedMs=${Math.round(performance.now() - requestStartedAt)}`,
      );
      const response = decodeResponse(JSON.parse(line));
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
      // Transport failure: the worker's state is unknown, so kill and
      // reap it and remove the request directory; a later operation
      // starts a fresh worker and this request is never replayed.
      const failed = active ?? handle;
      if (failed !== undefined) await teardown(failed);
      throw cause;
    } finally {
      clearInterval(heartbeat);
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
      // the closed flag when their turn comes and never execute. The
      // request directory is removed once the queue settles.
      if (handle !== undefined && handle.child.exitCode === null) handle.child.kill();
      await queue;
      if (handle !== undefined) await teardown(handle);
    },
  };
};

/**
 * Spawn the persistent ACL worker through node:child_process with stdin
 * ignored: requests are files dropped in its request directory, answers
 * are JSON lines on stdout, and diagnostics use stderr.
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
