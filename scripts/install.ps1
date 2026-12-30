# Release template. The script block keeps installer preferences local to this invocation.
& {
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $false

    $version = '@@LANDO_VERSION@@'
    if ($version.StartsWith('@@')) {
        throw 'This is a template. Use install.ps1 from the Lando release assets.'
    }
    $baseUrl = '@@LANDO_BASE_URL@@'
    if ($env:LANDO_INSTALL_BASE_URL) { $baseUrl = $env:LANDO_INSTALL_BASE_URL }
    if ($env:OS -ne 'Windows_NT') {
        throw 'Unsupported platform. Run this installer on Windows, or use install.sh on macOS or Linux.'
    }

    # An x64 PowerShell on ARM64 Windows reports AMD64 in its own environment.
    $arch = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
    switch ($arch) {
        'AMD64' { $platform = 'windows-x64'; $digest = '@@LANDO_SHA_WINDOWS_X64@@' }
        'ARM64' { $platform = 'windows-arm64'; $digest = '@@LANDO_SHA_WINDOWS_ARM64@@' }
        default { throw "Unsupported Windows architecture '$arch'. Use Windows on x64 or ARM64." }
    }

    # Create the directory with a private ACL even if TEMP is on a shared volume.
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "lando-install-$([Guid]::NewGuid())"
    $dir = [IO.DirectoryInfo]::new($tmp)
    try {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
        if ($PSVersionTable.PSEdition -eq 'Desktop') { $dir.Create($acl) }
        else { [IO.FileSystemAclExtensions]::Create($dir, $acl) }
    } catch {
        throw 'Cannot create a private temporary directory. Set TEMP to a writable directory on an NTFS volume and retry.'
    }

    try {
        $binary = Join-Path $tmp 'lando.exe'
        $url = "$($baseUrl.TrimEnd('/'))/lando-$platform.exe"
        if ($url -notmatch '^(https?|file)://') {
            throw 'Use an HTTPS, HTTP, or file:// artifact directory for LANDO_INSTALL_BASE_URL.'
        }
        Write-Host "Downloading Lando $version for $platform..."
        try {
            if ($url -match '^file://') {
                Copy-Item -LiteralPath ([Uri] $url).LocalPath -Destination $binary
            } else {
                if ($PSVersionTable.PSEdition -eq 'Desktop' -or $env:LANDO_INSTALL_NONINTERACTIVE -eq '1' -or [Console]::IsOutputRedirected) {
                    # Windows PowerShell's download progress makes large transfers much slower.
                    $ProgressPreference = 'SilentlyContinue'
                }
                Invoke-WebRequest -Uri $url -OutFile $binary -UseBasicParsing
            }
        } catch {
            throw "Could not download Lando $version for $platform. Check your connection or artifact mirror and retry."
        }

        if ((Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash -ne $digest) {
            throw "SHA-256 checksum mismatch for Lando $version ($platform). Get a fresh copy from the release and retry."
        }

        $installArgs = @('meta:install')
        if ($env:LANDO_INSTALL_DIR) {
            $destination = $env:LANDO_INSTALL_DIR
            if ($PSVersionTable.PSVersion -ge [Version] '7.3') {
                $PSNativeCommandArgumentPassing = 'Standard'
            } elseif ($destination -match '\s') {
                # Legacy PowerShell adds quotes around spaces but doesn't escape trailing backslashes.
                $destination = $destination -replace '(\\+)$', '$1$1'
            }
            $installArgs += @('--dir', $destination)
        }
        if ($env:LANDO_INSTALL_ALLOW_DOWNGRADE -eq '1') { $installArgs += '--allow-downgrade' }
        try {
            & $binary @installArgs
        } catch {
            throw 'Cannot start the verified binary. Check that TEMP permits executing programs, then retry.'
        }
        if ($LASTEXITCODE -ne 0) { throw "Lando meta:install failed (exit $LASTEXITCODE)." }

        $shellenv = & $binary shellenv --shell=powershell | Out-String
        if ($LASTEXITCODE -ne 0) { throw 'Lando was installed, but shellenv failed. Run lando shellenv from the installed path to retry.' }
        Invoke-Expression $shellenv
        if ($env:LANDO_INSTALL_SKIP_SETUP -eq '1') { return }
        $setupArgs = @('setup')
        if ($env:LANDO_INSTALL_RUN_SETUP -eq '1') {
            $setupArgs += '--yes'
        } elseif ($env:LANDO_INSTALL_NONINTERACTIVE -eq '1' -or [Console]::IsInputRedirected) {
            return
        } elseif ((Read-Host 'Run lando setup now? [y/N]') -notmatch '^y(es)?$') {
            return
        }
        & (Get-Command lando.exe -CommandType Application | Select-Object -First 1) @setupArgs
        if ($LASTEXITCODE -ne 0) { throw "Lando was installed, but setup failed (exit $LASTEXITCODE). Run lando setup to retry." }
    } finally {
        # Windows can keep a program open for a moment after it exits, for example to scan it.
        # A leftover download must not fail the install or hide why it failed.
        $removed = $false
        for ($attempt = 0; -not $removed -and $attempt -lt 20; $attempt++) {
            if ($attempt -gt 0) { Start-Sleep -Milliseconds 250 }
            try {
                Remove-Item -LiteralPath $tmp -Recurse -Force
                $removed = $true
            } catch { }
        }
        if (-not $removed) { Write-Warning "Could not delete the temporary download. You can delete it yourself: $tmp" }
    }
}
