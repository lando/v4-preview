# Run only on the disposable hosted Windows runner. No persistent PATH changes.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:QUALIFICATION_RUNNER -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Native Windows x64 is required'
}
$head = git rev-parse HEAD
if ($LASTEXITCODE -or $head -ne $env:GITHUB_SHA -or $PWD.Path -notmatch ' ') {
    throw 'Expected the triggering commit in a path with spaces'
}
Write-Host "Commit $head on $([Environment]::OSVersion.VersionString), image $env:ImageVersion"

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -or !$vs) { throw 'Visual Studio x64 tools missing' }
& "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
if ($env:VSCMD_ARG_TGT_ARCH -ne 'x64' -or !$env:WindowsSdkDir) { throw 'Missing x64 MSVC / Windows SDK' }
Get-Command cl.exe, link.exe, clang.exe, lld-link.exe | Select-Object Name, Source
$env:BLOOD_CC = (Get-Command clang.exe).Source
$clang = & $env:BLOOD_CC --version
if ($LASTEXITCODE -or ($clang -join ' ') -notmatch 'clang version (\d+)' -or [int]$Matches[1] -lt 16) {
    throw 'Clang 16 or newer required'
}
$clang
$target = & $env:BLOOD_CC -dumpmachine
if ($LASTEXITCODE -or $target -notlike 'x86_64-*-windows-msvc*') { throw 'Need x64 MSVC Clang' }
lld-link.exe --version
if ($LASTEXITCODE) { throw 'lld-link unavailable' }

# Use the existing TypeScript test oracle from the hosted tool cache.
$node = Get-ChildItem "$env:RUNNER_TOOL_CACHE\node\24.*\x64\node.exe" | Select-Object -First 1
if (!$node) { throw 'Node 24 test runtime missing from the hosted cache' }
$env:PATH = "$($node.DirectoryName);$env:PATH"
node --version
if ($LASTEXITCODE) { throw 'Node unavailable' }
python -c "import sys, platform; print(sys.version, platform.machine()); sys.exit(sys.version_info < (3,12) or sys.maxsize <= 2**32)"
if ($LASTEXITCODE) { throw '64-bit Python 3.12+ required' }

python -X utf8 -B native/platform/test_qualification.py
if ($LASTEXITCODE) { throw 'Fixture checks failed' }
python -X utf8 -B native/platform/toolchain.py setup
if ($LASTEXITCODE) { throw 'Pinned Blood ZIP setup failed' }
python -X utf8 -B -u native/platform/test.py --repeat --product
if ($LASTEXITCODE) { throw 'Windows qualification failed' }
