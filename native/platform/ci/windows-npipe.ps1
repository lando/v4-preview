# Run only on the disposable hosted Windows runner. No persistent PATH changes.
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath 'native/provider/windows/check.py' -PathType Leaf)) {
    throw 'Reviewed named-pipe fixture missing from this commit'
}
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

py -3.12 -c "import platform, sys; print(sys.version); sys.exit(platform.machine() != 'AMD64' or sys.maxsize <= 2**32)"
if ($LASTEXITCODE) { throw 'Native x64 Python 3.12 required' }
py -3.12 -B native/platform/toolchain.py setup
if ($LASTEXITCODE) { throw 'Pinned Blood ZIP setup failed' }

$archive = Join-Path $env:RUNNER_TEMP 'llhttp-9.5.0.tar.gz'
$url = 'https://codeload.github.com/nodejs/llhttp/tar.gz/refs/tags/release/v9.5.0'
Invoke-WebRequest -Uri $url -OutFile $archive -TimeoutSec 90
$pin = '956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362'
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne $pin) { throw 'Unexpected llhttp archive' }

# The fixture owns the unique private pipe. Supply no daemon or endpoint.
foreach ($key in 'DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','CONTAINER_HOST','CONTAINER_CONNECTION') {
    [Environment]::SetEnvironmentVariable($key, $null, 'Process')
}
$env:BLOOD_TOOLCHAIN = 'local'
$env:BLOOD_OFFLINE = '1'
$env:PATH = "$(Resolve-Path 'native/platform/.local/windows-x64/bin');$env:PATH"
py -3.12 -B -u native/provider/windows/check.py $archive
if ($LASTEXITCODE) { throw 'Synthetic named-pipe qualification failed' }
