/**
 * Exact thumbprint lookup in the Windows Root stores. `certutil -store` is a search: a store index
 * exits 0 and can print a different certificate, or none. PowerShell compares `Thumbprint`.
 */

export const WSL_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

const THUMBPRINT_PROBE = `& { param($Thumbprint) $ErrorActionPreference = 'Stop'; if ($Thumbprint -notmatch '^[0-9A-Fa-f]{40}$') { exit 2 }; foreach ($scope in @('CurrentUser','LocalMachine')) { $hit = @(Get-ChildItem -Path "Cert:\\$scope\\Root" | Where-Object { $_.Thumbprint -eq $Thumbprint }); if ($hit.Count -gt 0) { Write-Output $scope; exit 0 } }; Write-Output 'missing'; exit 0 }`;

export const DESKTOP_PROBE =
  "if (Get-Process -Name explorer -ErrorAction SilentlyContinue) { 'desktop' } else { 'none' }";

export const powershellArgs = (command: string, thumbprint?: string): readonly string[] => [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  command,
  ...(thumbprint === undefined ? [] : ["-Thumbprint", thumbprint]),
];

export const thumbprintProbeArgs = (sha1: string): readonly string[] =>
  powershellArgs(THUMBPRINT_PROBE, sha1);

export type WindowsStoreHit = "CurrentUser" | "LocalMachine" | "missing";

export const parseWindowsStoreHit = (exitCode: number, stdout: string): WindowsStoreHit | undefined => {
  if (exitCode !== 0) return undefined;
  const line = stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .findLast((entry) => entry.length > 0);
  if (line === "CurrentUser" || line === "LocalMachine" || line === "missing") return line;
  return undefined;
};

export const parseDesktop = (exitCode: number, stdout: string): boolean =>
  exitCode === 0 &&
  stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .some((entry) => entry === "desktop");
