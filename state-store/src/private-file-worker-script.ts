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
# Finding a cmdlet by name inspects every installed module, which can outlast the start budget.
$PSModuleAutoLoadingPreference = 'None'
Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Utility", "$PSHOME\\Modules\\Microsoft.PowerShell.Security"
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
# An elevated token may assign newly created directories to its default owner rather than its user.
$creationOwners = @($sid.Value, $identity.Owner.Value)
${FILE_ACL_OPERATIONS}
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $id = $null
  try {
    $request = $line | ConvertFrom-Json
    $id = [string]$request.id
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
      if (([IO.File]::GetAttributes($path) -band $specialFile) -ne [IO.FileAttributes]::Directory) { throw 'Expected a real directory.' }
      $directoryAcl = Get-Acl -LiteralPath $path
      if (-not $directoryAcl.AreAccessRulesProtected -and
          $directoryAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -in $creationOwners -and
          $directoryAcl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]).Count -eq 0 -and
          $directoryAcl.GetAccessRules($false, $true, [Security.Principal.SecurityIdentifier]).Count -gt 0) {
        [Console]::Out.WriteLine((@{ id = $id; ok = $false; inherited = $true } | ConvertTo-Json -Compress))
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
    [Console]::Out.WriteLine((@{ id = $id; ok = $true } | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false } | ConvertTo-Json -Compress))
  }
}
`.trim();
