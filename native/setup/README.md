# Native managed runtime setup (Linux)

`setup` ports the managed Linux Podman runtime path from `provider-lando` and
`container-runtime/podman`: manifest-pinned runtime bundle acquisition and
SHA-256 verification, in-process archive extraction, runtime configuration
files, private runtime directory preparation, delegated `systemd-run --user
--scope` launch, state and readiness records, and `shutdown`.

This package is a development entry point only right now; `meta:setup` and
`apps:poweroff` are NOT routed in the shipped CLI until the Linux setup scope
below is finished.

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

The development argv parser and renderer stay in `setup/main.blood`; there is
no exported `setup.run(argv)` command table entry.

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

## Lifecycle proof

Admission writes `runtime-shutdown.json` before spawn. Runtime ownership requires
the exact managed Podman argv (root, runroot, config, socket, and managed scope
wrapper), never a path substring. Readiness uses bounded `engineapi` pings, then
observes the service cgroup placement (`delegated` or `shared`) and records it
in the launch record. Setup writes the reference `setup-state.json` and
`readiness.json` shapes. Shutdown verifies the owned PID, reads the container
inventory before termination, waits for exit, removes socket/pid metadata, and
terminates only its own rootless pause process after proving quiescence.

## Not ported yet

- nftables (`nft`) provisioning for netavark network creation.
- CA trust, proxy, and shell integration (explicit `--skip-*` flags are
  required so setup refuses an unported feature instead of guessing).
- macOS and Windows managed runtimes; WSL targets are refused before mutation.
