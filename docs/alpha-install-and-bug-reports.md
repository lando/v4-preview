---
title: Get a v4.0.0-dev.N binary and run setup
description: Install the Lando 4 Alpha, run setup, and attach the right diagnostics to a bug report.
---

# Get a v4.0.0-dev.N binary and run setup

Install an unsigned `v4.0.0-dev.N` binary, set up its container provider, and check the result with `lando doctor`. Lando v4 is an experimental Alpha, not a production-ready release.

The recommended path is the GitHub prerelease below, installed with the script attached to it. Source builds and troubleshooting follow the installation and setup steps.

## Current install options

### Option 1: GitHub dev prerelease (all six platforms)

The GitHub prerelease ships unsigned `v4.0.0-dev.N` binaries for every compile target, plus an installer script for each shell. Its assets are:

- `lando-linux-x64`
- `lando-linux-arm64`
- `lando-darwin-x64`
- `lando-darwin-arm64`
- `lando-windows-x64.exe`
- `lando-windows-arm64.exe`
- `SHA256SUMS`
- `install.sh` and `install.ps1`

Targets: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `windows-x64`, `windows-arm64`.

Lando's managed runtime does not require Docker or a system Podman installation. On Intel Macs (`darwin-x64`), the managed runtime is not supported: install and start Docker Desktop before setup, then choose Docker when setup asks.

**To install with the release's installer script:**

1. Go to the [Releases page](https://github.com/lando/v4-preview/releases) and find the latest `v4.0.0-dev.N` prerelease.
2. Copy the install command for your shell from the release notes and run it. On Linux, macOS, and WSL it has this shape, with the release tag in place of `<tag>`:

```bash
curl -fsSL https://github.com/lando/v4-preview/releases/download/<tag>/install.sh | sh
```

The script installs that one release. It downloads the binary for your host, checks it against a SHA-256 written into the script, installs it as `lando` without touching a Lando 3 install, prints the command that puts it on PATH, and offers to run `lando setup`. [Install with the POSIX installer](./guides/install/posix-installer.mdx) and [Install Lando on Windows](./guides/install/windows-installer.mdx) describe each step and the variables that change it.

The scripts on a dev prerelease are unsigned, like its binaries. [Verify the installer scripts](./guides/install/verify-installer-scripts.mdx#check-an-unsigned-prerelease) says what that does and doesn't protect against.

**To install by hand:**

1. Go to the [Releases page](https://github.com/lando/v4-preview/releases) and find the latest `v4.0.0-dev.N` prerelease. Pick the asset for your platform.
2. Download that binary and `SHA256SUMS`.
3. Verify the checksum:

```bash
grep ' lando-linux-x64$' SHA256SUMS | sha256sum -c
```

Replace `lando-linux-x64` with the asset you downloaded. `SHA256SUMS` lists every platform; checking the whole file fails when the other binaries are not in this directory. The piped command must report `OK` for that file (for example `lando-linux-x64: OK`). If it does not, delete the binary and `SHA256SUMS`, then download them again from the same dev prerelease.

On Windows, check the downloaded asset in PowerShell before installing it:

```powershell
$asset = 'lando-windows-x64.exe'
$expected = (Get-Content .\SHA256SUMS | Where-Object { $_ -match "\s$([regex]::Escape($asset))$" }).Split()[0]
$actual = (Get-FileHash ".\$asset" -Algorithm SHA256).Hash
if (-not $expected -or $actual -ne $expected) { throw "SHA-256 mismatch for $asset" }
```

Use `lando-windows-arm64.exe` for ARM64 Windows. The command exits with an error if the downloaded binary does not match its `SHA256SUMS` entry.

4. Install the verified binary. On Linux or macOS, make it executable first:

```bash
chmod +x lando-linux-x64
./lando-linux-x64 meta:install
```

Replace `lando-linux-x64` with your asset name. Windows:

```powershell
.\lando-windows-x64.exe meta:install
```

Run the PATH command printed by `meta:install`, then check `lando --version`. If you have Lando 3 installed, verify that `command -v lando` (or `Get-Command lando` in PowerShell) points to the Alpha binary. See [Put lando on PATH and run setup](./guides/install/path-and-setup.mdx).

Prefer the GitHub release. If no dev prerelease exists yet, download the `lando-<platform>` artifact from a successful main CI run (GitHub login required). Extract the zip and verify the binary yourself.

## Run lando setup

If you installed by hand, put the verified Alpha binary on PATH before continuing. If you used the installer script, run the `shellenv` line it printed. Either way, check that `lando` resolves to that binary, not an existing Lando 3 installation. See [Put lando on PATH and run setup](./guides/install/path-and-setup.mdx).

### Choose setup for your platform

Run setup in your terminal and follow the prompts. On supported hosts, choose the recommended Lando-managed runtime; it does not require Docker or system Podman. On an Intel Mac (`darwin-x64`), install and start Docker Desktop first, then choose Docker when setup asks. Setup does not install Docker for you.

```bash
lando setup
```

Setup saves your choice for later commands. If you already have a saved provider or an environment override, setup keeps that selection instead of showing the provider menu. See [Switch providers](./guides/setup/provider-selection.mdx#switch-providers) when you need to change it.

`lando setup --yes` consents to automatic prerequisite installation, including uidmap on Ubuntu and Debian, subordinate ID ranges, and cgroups delegation, and to trusting the local CA in the system store and installing the router's port helper. It does not switch providers or enable lingering; setup asks about lingering separately, and `--enable-linger` approves it in automation. Setup asks for administrator access through `sudo` itself, once per run; see [When setup needs administrator access](./guides/install/path-and-setup.mdx#when-setup-needs-administrator-access). Alpha setup can still fail if host prerequisites or the managed runtime cannot start; follow the reported diagnosis rather than assuming setup completed.

### Verify setup

After setup, run:

```bash
lando doctor
```

Review any reported issues before starting an app. If doctor offers a fix, use `lando doctor --fix` when appropriate. Once setup is working, continue with [Start, inspect, and tear down an app](./guides/tutorial/app-lifecycle.mdx).

### Fix Linux host prerequisites

On Ubuntu and Debian, setup makes these changes itself after you approve them. Use these steps only when setup identifies a missing prerequisite it cannot fix, or when you declined. They change host configuration and need administrator privileges. After fixing the reported problem, rerun `lando setup`, then `lando doctor`.

**uidmap (Fedora/RHEL and unrecognized distros):**

```bash
sudo dnf install shadow-utils
lando setup
```

**Missing subuid/subgid ranges:**

```bash
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 $USER
lando setup
```

**cgroups v2 delegation:**

```bash
sudo mkdir -p /etc/systemd/system/user@.service.d
echo -e "[Service]\nDelegate=cpu cpuset io memory pids" | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
sudo systemctl daemon-reload
lando setup
```

**No systemd user manager (headless servers, SSH without a login session, CI runners):** rerun `lando setup` in a terminal and approve enabling lingering, pass `--enable-linger`, or run:

```bash
loginctl enable-linger $USER
lando setup
```

Lingering keeps your user manager running after logout and reboot. It also creates `/run/user/<uid>`. When your session has no runtime directory, setup requires lingering: it stops with `HostChangeConsentRequiredError` (or `HostChangeDeclinedError` when you answer no) before it downloads anything, and names these options. Logging in through a session with pam_systemd, such as a desktop or SSH login, also creates the directory.

**Missing private runtime directory base:** on a host without systemd, setup reports `Rootless Podman requires a private runtime directory base for your session.` The managed runtime needs `/run/user/<uid>`, or an `XDG_RUNTIME_DIR`, that is a directory you own and no other user can write to. The error's remediation lists each directory it rejected with the reason and the fix. Logging out and back in usually recreates `/run/user/<uid>`. If your session manager does not, create a directory you own and export it:

```bash
install -d -m 0700 "$HOME/.lando-runtime"
export XDG_RUNTIME_DIR="$HOME/.lando-runtime"
lando setup
```

Lando creates its own `lando-<id>` directory under that base; it never uses the base directly.

### Use Docker as a Linux fallback

If the managed runtime still cannot install and system Docker is already working, use the fallback below. If you already have apps on another provider, follow [Switch providers](./guides/setup/provider-selection.mdx#switch-providers) first.

```bash
lando setup --provider=docker
```

Setup saves Docker as your provider. Run `lando doctor` to verify the result. Docker is the supported path on Intel Mac and a fallback on Linux, not the default on other targets. See [Override the provider for one command](./guides/setup/provider-selection.mdx#override-the-provider-for-one-command) for temporary overrides.

### Option 2: Build from source

Use this alternative if you are contributing or prebuilt binaries are unavailable. You need Git and the repository-supported Bun version. Run the following in your terminal:

```bash
git clone https://github.com/lando/v4-preview.git
cd v4-preview
bun install
bun run codegen
bun run core/bin/lando.ts setup
bun run --filter='@lando/core' build:container-helper
bun run build
# Use the source CLI directly:
bun run core/bin/lando.ts --version
```

The in-container helper is built with Lando itself, so run setup first. You don't need Go installed.

## Installers and update manifests (not yet available)

The following install paths are **not yet available** in Alpha:

- **Installer hosts.** `https://get.lando.dev` does not serve Lando 4. Do not pipe a `get.lando.dev` URL into a shell. Use the `install.sh` or `install.ps1` attached to a dev prerelease, with the command from that release's notes.
- **Channel manifests** at `https://update.lando.dev/v4/{stable,next,dev}.json`. The host is not live. `lando update` cannot fetch a signed channel manifest, so in-place self-update is not a usable path in Alpha; install a newer dev prerelease with its installer script, by hand, or from source. A permission failure during update still names the path and stops without elevating.
- **Signed artifacts.** Alpha binaries and installer scripts are unsigned on every platform, including Windows and macOS. GPG and cosign signatures, Sigstore bundles such as `install.sh.sigstore.json`, `SHA512SUMS`, the CycloneDX SBOM, and SLSA provenance are not published for Alpha builds; only `SHA256SUMS` is. The installer script checks the binary against the SHA-256 it carries, and the by-hand steps above check it against `SHA256SUMS`. Neither is a signature.
- **`releases/latest`.** There is no stable release, so there is no `releases/latest` v4 binary or installer. Do not download `https://github.com/lando/core/releases/latest/download/lando-linux-x64`; that is Lando 3, not this product. In CI, use a specific dev prerelease tag in the installer URL.
- **Windows setup** is still being validated in Alpha and may fail. Include `lando doctor` output when it does.

These will be stood up before Beta. For now, use the GitHub prerelease or build from source paths above.

## Release status

Public Alpha 1 is the current milestone. Earlier internal phases are pre-alpha, and Beta follows Alpha. The `dev` channel ships unsigned `4.0.0-dev.N` artifacts and their installer scripts. Signing, signed installers at `get.lando.dev`, and self-update are later milestones, not Alpha delivery claims. The manual signed release pipeline is a separate path.

The rest of the Lando documentation describes Lando as released. Where a documented install, update, signing, or catalog feature is not available in an Alpha build, this page is the record of that gap.

Compiling six binaries is not Alpha acceptance. Live `lando setup` and `lando doctor` currently run in `platform-readiness`, and the canonical Drupal and Rails journeys currently run in `drupal-journey` and `rails-journey`, on Linux x64 and Linux arm64 only. macOS and Windows self-hosted runner coverage is deferred until those runners exist.

## Bug report checklist

Before filing an Alpha bug, run diagnostics and include the output:

```bash
lando doctor
```

Include these artifacts when available:

- The command you ran, its full stdout/stderr, and its exit code.
- `lando doctor` output.
- Any diagnostic `logsDir` and `cacheDir` paths printed in the failure report.
- The install path you used: the release's installer script, a binary you downloaded by hand, or built from source.
- Host details: operating system, architecture, Bun version, and provider runtime details when the bug involves setup/start/stop/destroy.

Do not paste secrets or credentials. Lando's own diagnostics redact secret-shaped values plus any secret value Lando resolved during that command, but shell transcripts and logs you copy from other tools or your project can still contain sensitive data.

To report a security vulnerability, follow [SECURITY.md](../SECURITY.md) instead of opening a public issue.
