# Native engine observations

The caller supplies an already authorized local Unix socket for Docker, Podman or Lando's Podman engine. The probe only sends GET requests for engine info, filtered discovery and inspection by full ID. It does not locate, start or alter an engine.

## Build and verify

Run `./test.sh` here with Blood 0.0.26, Clang 19, libcurl headers and library (7.83+ with Unix sockets and the header API), and Python 3. Build a retained executable with `blood --frozen build probe.main --release -o /tmp/provider`. Runtime requires system libcurl and its dependencies. To measure this trusted Linux build and its resolved shared libraries, run `python3 footprint.py /tmp/provider`. It counts file sizes once per resolved path, including the loader. It excludes the virtual kernel DSO and libraries loaded later by plugins.

Run `./reference.sh /tmp/provider` for comparisons with the current TypeScript engine clients. This optional test needs the repository's pinned Bun and registry access. It copies unmodified source to a temporary directory and installs the locked effect and semver versions there with scripts disabled. Each client talks to its own synthetic Unix peer. Tests compare request traces, exact success JSON after projection, exit codes and error tags. They do not compare full diagnostic text. The release binary never invokes Bun or Python.

```
provider [--cancel-stdin] docker|podman|lando /absolute/socket info
provider [--cancel-stdin] docker|podman|lando /absolute/socket capabilities
provider [--cancel-stdin] docker|podman|lando /absolute/socket list [APP]
provider [--cancel-stdin] docker|podman|lando /absolute/socket inspect APP FULL_ID
```

This contract probe emits one JSON document. It clears arbitrary list labels and excludes raw info, environment variables and health logs. App and service identities, container names and app paths remain visible. Diagnostics go to stderr. Exit codes are 1 for failure, 2 for usage and 130 for cancellation. With `--cancel-stdin`, supply a read-only pipe. Data or EOF cancels the transfer. An invalid descriptor is a provider error.

## Blood integration

Add `native/provider/lib` as a workspace member with `Dep { name: "provider", allow_ffi: true }`. Provide `provider.Transport` at the trusted composition root. The library links `lando_provider_get_v2` from `lib/transport.c`. Its three lengths cover body, minimum API header and maximum API header. Construct `provider.Engine { backend: .Docker, socket: path }` and run synchronous operations on a worker.

- `provider.capabilities(engine)?` returns a typed subset of observed facts. Missing facts remain absent. Architectures are allowlisted and only numeric two- or three-part versions are surfaced. The lower-level `provider.info(engine)?` returns internal JSON. Never log it.
- `provider.discover(engine, app)?` accepts an optional app and returns service rows, including internal labels. Publications remain unknown. The caller must compose applied plans, scratch filtering and ownership checks separately.
- `provider.inspect(engine, app, id)?` requires a nonempty app and 64 lowercase hex digits. Discovery must return the ID for that app. The inspection must match the ID and app/service labels. Missing containers and mismatches fail explicitly. This strict inspection reports HTTP errors. The TypeScript unplanned list helper instead retains the discovery row and marks publications missing on 404. Preserve that distinction when composing list. Only state, parked status, health and exit evidence are projected alongside identities. Inspection does not prove ownership or authorization.
- `provider.plan_lifecycle(action, services)?` takes a closed set of planned services for one app and computes start or stop precedence. Supply recorded dependencies for stops. A start cycle fails. A stop cycle sets `serial_fail_fast` and reverses input order. No executor, ownership authorization, readiness gates, side effects or durable writes are provided.

Docker starts at 1.43. A version-shaped 400 can trigger one retry at 1.44. Version headers take precedence over JSON fields and message text. Malformed or incompatible ranges fail closed. Inspection reuses a raised prefix from discovery. Callers can pin `docker_api` to `.V143` or `.V144`. Podman and Lando use /v6.0.0. No cross-operation cache, parallel negotiation sharing, host environment overrides or feature-floor selection is implemented.

Each HTTP attempt has a 5-second timeout, a URL shorter than 8192 bytes and a 4 MiB body limit. Each version header is limited to 32 bytes. For cancellation keep the dedicated read pipe `cancel_fd` open until return. The default -1 disables cancellation. Polling covers HTTP waits, including retry. It does not interrupt JSON decoding. Only complete responses are decoded. No user-facing streaming API is available.

## Coverage boundary

Tests use synthetic peers and pure plans on Linux x86-64. No live acceptance cells ran (0 of 12). Other architectures, macOS and Windows remain unverified. This implements portions of capabilities, list and inspect, with zero complete operations out of the 64 runtime operations. It excludes managed machines, endpoint discovery, named pipes, SSH, TCP/TLS, registry access, exec, logs, uploads, volumes, mutations and the full SDK diagnostic and remediation context.
