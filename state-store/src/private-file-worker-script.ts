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
# Directory reads also request the owner: the verify-directory inherited
# probe compares it, and .NET returns only the sections asked for.
$directoryAccessSection = $accessSection -bor [Security.AccessControl.AccessControlSections]::Owner
$specialFile = [IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint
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
    return [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($path), $directoryAccessSection)
  }
  return [IO.Directory]::GetAccessControl($path, $directoryAccessSection)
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
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
# An elevated token may assign newly created directories to its default owner rather than its user.
$creationOwners = @($sid.Value, $identity.Owner.Value)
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
        if (([IO.File]::GetAttributes($path) -band $specialFile) -ne [IO.FileAttributes]::Directory) { throw 'Expected a real directory.' }
        $directoryAcl = Read-DirectoryAcl $path
        if (-not $directoryAcl.AreAccessRulesProtected -and
            $directoryAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -in $creationOwners -and
            $directoryAcl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]).Count -eq 0 -and
            $directoryAcl.GetAccessRules($false, $true, [Security.Principal.SecurityIdentifier]).Count -gt 0) {
          $workerWriter.WriteLine('{"id":"' + $id + '","ok":false,"inherited":true}')
          $workerWriter.Flush()
          Write-WorkerDebugStage "response-written id=$id ok=false inherited=true"
          continue
        }
        ${aclAssertions(DIRECTORY_INHERITANCE, "$directoryAcl")}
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
