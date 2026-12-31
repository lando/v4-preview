# Native managed runtime setup (Linux)

`setup` ports the managed Linux Podman runtime path from `provider-lando` and
`container-runtime/podman`: manifest-pinned runtime bundle acquisition and
SHA-256 verification, in-process archive extraction, runtime configuration
files, private runtime directory preparation, delegated `systemd-run --user
--scope` launch, state and readiness records, and `shutdown`.

The shipped CLI routes `setup` and `meta:setup` to this package. It refuses
unported host steps by name before making changes. `apps:poweroff` belongs to
the lifecycle package and calls the runtime-only shutdown API below.

## Typed entry points

- `plan_setup(installation, options) -> Result<SetupPlan, Failure>` resolves the
  pinned bundle, private runtime base (owner and ancestry proven), layout, and
  planned changes without mutating the host.
- `approve_setup(plan) -> ApprovedSetupPlan` turns a plan into the approval
  proof required by `apply_setup`.
- `apply_setup(approved) -> Result<ReadyRuntime, Failure>` acquires the shared
  provider launch lock, re-observes an already healthy matching runtime, and
  otherwise stages, publishes, admits, launches, and verifies readiness.
- `setup.ensure_ready(ManagedTarget) -> Result<ReadyRuntime, Failure>` is called
  once before opening the engine for lifecycle, logs or exec. It returns the
  answering `socket_path` for the selected target, adopting or relaunching an
  installed runtime without downloading or replacing a live runtime while it
  has running or paused containers. A missing install requires `lando setup`.
  Pass an external target for probe-only behavior. Do not call this from poweroff,
  which must not start an engine.
- `setup.shutdown(ManagedTarget) -> Result<ShutdownResult, Failure>` is the last
  call in poweroff, after lifecycle has stopped apps and decided that background
  teardown is allowed. It must acquire the launch lock. It will not terminate the
  managed service if its container inventory cannot be read or lists a container
  not known to be stopped. `Failure.ShutdownBusy` names the blockers. External
  engines are not stopped.

`ManagedTarget` is opaque and carries its path-bound kind: Linux, WSL, macOS
machine, Windows machine, or external. Only the Linux managed runtime and
external socket probe are implemented here; other kinds refuse before
mutation.

The shipped command uses the common argv parser and renderer. There is no
standalone setup or poweroff dispatcher in this package.

## Acquisition and publication safety

Runtime bundles download through `fetch.Downloader` and extract through
`acquire.Sources.archive`; no host `curl` or `tar` subprocess is used. While the
source snapshot lease is held, the verified tree is copied into a private
owner-only staging directory, checking every entry is a regular file or
directory and preserving executable modes.

Publication keeps the previous `runtime/bin` as `bin.previous-*` until the new
runtime has launched and passed readiness. A failed launch restores the
previous installation. A later setup under the provider launch lock clears
stale stages, restores a missing runtime bin from the newest backup, and cleans
old backups only after the replacement is healthy.
Setup records `in-progress` under the launch lock before runtime changes.
A normal failure records `failed`; a run interrupted before settlement leaves
`in-progress` for the next setup to recover.

## Lifecycle proof

Admission writes `runtime-shutdown.json` before spawn. Runtime ownership requires
the exact managed Podman argv (root, runroot, config, socket, and managed scope
wrapper), never a path substring. Readiness uses bounded `engineapi` pings, then
observes the service cgroup placement (`delegated` or `shared`) and records it
in the launch record. Setup writes the reference `setup-state.json` and
`readiness.json` shapes. Shutdown verifies the owned PID, reads the container
inventory before termination, waits for exit, removes socket/pid metadata, and
terminates only its own rootless pause process after proving quiescence.

## Local certificate authority

Setup creates the shared local CA even with `--skip-install-ca`, which
skips trust installation only. On Linux the directory follows `mkcert -CAROOT`:
`CAROOT`, otherwise `XDG_DATA_HOME/mkcert`, otherwise `HOME/.local/share/mkcert`.
Native setup installs the same checksum-pinned mkcert binary and markers as
the reference, for use by either CLI. Native CA creation uses
`fetch.CertificateCrypto` rather than executing mkcert. It writes the same
PEM files, encodes the private key as PKCS#8, and uses the reference's
`lando-root.lck` advisory lock.

The private stage holds the complete pair before `rootCA.pem` is linked into
place. That certificate is the reference's write-once marker. If interrupted
between publishing it and its key, native setup resumes only with the staged
key that cryptographically matches that same certificate. Neither final file
is replaced. A pre-existing certificate with no matching staged key is kept
unchanged, even if its private key is missing.

After building `lando`, `setupcaller.main`, and `fetch_probe.main` (the last
as `dist/ca-fetch-probe`), run `bash setup/test-ca.sh /path/to/reference/lando`
for the opt-in Linux cross-implementation and SIGKILL test. It uses disposable
homes and a fake `sudo`, and never installs trust.

Approved system trust installation passes only the public CA certificate to
the host's fixed trust-anchor path, then refreshes the distro store. Run
`bash setup/test-system-trust.sh /path/to/reference/lando` to compare the text
and JSON plan, exact privileged argv, and certificate input with fake `sudo`.

## Router

On Linux, setup can propose the optional socket helper for ports 80 and 443.
The cold preview cannot run a command. After approval and launch, the router
checks the exact managed engine instance, ports, and unit ownership again.
Changed proposals need fresh terminal consent or are refused. The legacy
helper is never approved by `--yes`.

Like the reference, setup does not change host DNS. The default `lndo.site`
uses public DNS; a private domain needs an existing resolver rule. Run
`bash setup/test-router-proof.sh /path/to/reference/lando` for the read-only
plan comparison and the launch proof with a fake runner.

## Shell profile

Without `--skip-shell-integration` or `--no-interactive`, setup adds a
`LANDO4 shellenv` block to the shell's startup file (or to
`LANDO_SHELL_PROFILE`). It does not evaluate the profile, append a second
matching block, or change its mode. It replaces stale blocks belonging to
this installation and leaves foreign or malformed blocks alone. The profile
write never elevates. The SSH-agent sidecar is a separate, unavailable step.

`bash setup/test-shell-profile.sh /path/to/reference/worktree` compares file
bytes and modes with the reference profile writer without starting its SSH
sidecar. Run it after building `lando` and `dist/setupcaller`.

Setup records the path and digest of an installed or current shellenv block
when there is an existing install record. It does not create a record for an
executable it did not install.

## Existing Docker engines

`lando setup --provider=docker` can verify an existing Linux Docker engine
through a local Unix socket and record Docker as the default provider. It
does not install or launch a Docker daemon or a managed Podman runtime.
A data root that already has global services cannot switch provider in this build.
`bash setup/test-docker.sh` exercises setup without a real Docker daemon.

## Not ported yet

- Managed nftables (`nft`) provisioning for netavark network creation. Setup
  requires an existing executable on `PATH` before it applies the runtime plan.
- Browser-specific trust stores, router port-acquisition records, and the SSH
  agent sidecar.
- macOS and Windows managed runtimes; WSL targets are refused before mutation.
