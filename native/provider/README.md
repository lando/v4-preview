# Native engine discovery

This package reads an **explicit local Unix socket**. The caller selects an already running Docker engine (preferred API 1.43), Podman (6.0.0) or the Podman endpoint behind Lando. No engine is discovered or started. The release probe only issues GET requests.

## Build and verify

Run `./test.sh` here with Blood 0.0.26, Clang 19, libcurl development headers and library with Unix socket support, and Python 3 on PATH. Python only hosts the synthetic test peer. To retain the executable run `blood --frozen build probe.main --release -o /tmp/provider`. Runtime needs system libcurl and its dependencies. There is no Bun runtime.

```
provider [--cancel-stdin] docker|podman|lando /absolute/socket info
provider [--cancel-stdin] docker|podman|lando /absolute/socket list [APP]
```

This probe is a contract harness, not a Lando CLI command. It emits one JSON document, showing only the version for info and clearing labels for list. It does expose app and service identities and paths. It writes diagnostics to stderr and exits 1 for failures, 2 for usage and 130 on cancellation. With `--cancel-stdin`, supply a read-only pipe. Data or EOF cancels the transfer. A missing pipe or invalid descriptor is a provider error.

## Integration

Add `native/provider/lib` as a member of the consuming Blood 0.0.26 workspace. The sibling `probe` executable demonstrates the boundary. Use the library as `Dep { name: "provider", allow_ffi: true }` and provide `provider.Transport` at the composition root. Treat this low-level GET service as trusted internal infrastructure. Construct `provider.Engine { backend: .Docker, socket: path }` with a previously authorized endpoint. Call these synchronous operations on a worker.

- `provider.info(engine)?` returns the parsed engine document as `std.json.Value` for capability detection. No secrets or raw info should be logged.
- `provider.discover(engine, app)?` accepts an `Option<str>` and returns `Vec<provider.Service>`. Rows retain labels for internal processing. The engine and caller both filter by app. A parked label only counts on running containers. Publications remain unknown. See `container-runtime/src/podman/discover.ts` and `container-runtime/src/run-observation.ts`.
- Handle `provider.Failure` at the boundary. The harness demonstrates tag mapping. It omits response details, engine-specific remediation and full SDK capability metadata. Never treat a discovery row as ownership proof.
- For cancellation set `cancel_fd` to the read end of a dedicated pipe. Keep it open through return. The transport polls it before connecting and while waiting on HTTP, without consuming or closing it. The default -1 disables it. Cancellation does not interrupt JSON decoding. Each call owns its curl handles. The deadline is 5 seconds, URL length under 8192 bytes and body limit 4 MiB. The transport receives fragmented or chunked responses incrementally and only passes complete bodies to Blood. There is no user-facing streaming API.

## Coverage boundary

The 5 Blood tests include exact discovery JSON from the TypeScript orphan fixture. The 10 executable tests use only disposable Unix peers, including a synthetic create/run/pause/resume/exit/remove observation sequence. Those state changes are fixture inputs. No test creates or controls a real container.

This is part of one of 64 runtime operations (35 required, 29 optional) in `sdk/src/services/provider.ts`. **Zero complete SDK operations**. Info is below that interface. Of the 12 live provider matrix cells, 0 are exercised. Only the Linux x86-64 synthetic path was tested. Other architectures, macOS, Windows and other hosts are unverified.

Excluded are applied-plan and scratch merging, inspection, full capabilities, Docker version negotiation and overrides, engine liveness probes, endpoint resolution, managed machines, named pipes, SSH, TCP/TLS, registry access, runtime mutations, exec, logs, uploads and volume operations. Engines refusing the preferred API return HTTP errors. Before wiring list into the runtime, implement the plan, merge and inspect behavior of `makeAppliedPlanServiceList` in `container-runtime/src/container-provider.ts` and supply the runtime's redaction and remediation context.
