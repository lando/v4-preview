$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:QUALIFICATION_RUNNER -ne 'github-hosted' -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Expected Windows x64 build host'
}
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.ARM64 -property installationPath
if ($LASTEXITCODE -or !$vs) { throw 'Missing MSVC ARM64 build tools' }
& "$vs\Common7\Tools\Launch-VsDevShell.ps1" -HostArch amd64 -Arch arm64 -SkipAutomaticLocation
if ($env:VSCMD_ARG_TGT_ARCH -ne 'arm64' -or !$env:WindowsSdkDir) { throw 'Missing ARM64 Windows SDK' }
$env:BLOOD_CC = (Get-Command clang.exe).Source
& $env:BLOOD_CC --version
if ($LASTEXITCODE) { throw 'Clang unavailable' }
lld-link.exe --version
if ($LASTEXITCODE) { throw 'lld-link unavailable' }
python -I -B -u native/platform/ci/cross.py windows-arm64 build
if ($LASTEXITCODE) { throw 'Cross-build failed' }
