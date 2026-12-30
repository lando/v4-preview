# Native managed runtime setup (Linux)

`setup` ports the managed Linux Podman runtime path from `provider-lando` and
`container-runtime/podman`: manifest-pinned runtime bundle download and
SHA-256 verification, safe archive extraction, runtime configuration files,
private runtime directory preparation, delegated `systemd-run --user --scope`
launch, pid/launch/setup state, readiness, `--dry-run` with exact host changes
and elevation, refusal without consent, and `poweroff`.

This package is a development entry point only right now; `meta:setup` and
`apps:poweroff` are NOT routed in the shipped CLI until the runtime proof and
candidate extraction work below are finished.

What is not ported yet:

- nftables (`nft`) provisioning for netavark network creation.
- CA trust, proxy, and shell integration (explicit `--skip-*` flags are
  required so setup refuses an unported feature instead of guessing).
- macOS and Windows managed runtimes; both are refused before mutation.

Downloads go through the narrow `setup.Fetcher` service (`fetch.blood`):
URL, expected SHA-256, destination, optional size, deadline, cancellation fd
and typed `FetchFailure`. `CurlFetch` is a temporary implementation that uses
the host `/usr/bin/curl` subprocess with `--proto =https --tlsv1.2`, so
certificate verification and proxy trust use the system trust store. It honors
`deadline_ms` through `--max-time` but cannot observe `cancel_fd` yet; the
shared fetch service from `blood-ws/net` replaces it. Readiness ping uses
`native/engineapi` over the runtime socket. Archives extract with host `tar`
into a staging directory after entry names and link entries are checked. No
TLS code is linked into the binary.
