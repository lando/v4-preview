# Native engine observations

The caller supplies an already authorized local Unix socket for Docker, Podman or Lando's Podman engine. The probe only sends GET requests for engine info, filtered discovery and inspection by full ID. It does not locate, start or alter an engine.

## Build and verify

Run `./test.sh` here with Blood 0.0.26, Clang 19, libcurl headers and library (7.83+ with Unix sockets and the header API), and Python 3. Build a retained executable with `blood --frozen build probe.main --release -o /tmp/provider`. Runtime requires system libcurl and its dependencies. To measure this trusted Linux build and its resolved shared libraries, run `python3 footprint.py /tmp/provider`. It counts file sizes once per resolved path, including the loader. It excludes the virtual kernel DSO and libraries loaded later by plugins.

Run `./reference.sh /tmp/provider` for comparisons with the current TypeScript engine clients. This optional test needs the repository's pinned Bun and registry access or `--offline` with a populated Bun cache. It copies unmodified source to a temporary directory and installs the locked effect and semver versions there with scripts disabled. Each client talks to its own synthetic Unix peer. Tests compare request traces, exact success JSON after projection, exit codes and error tags. They do not compare full diagnostic text. The release binary never invokes Bun or Python.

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

For failed Unix connections, `provider.Failure` distinguishes `.SocketMissing`
(ENOENT), `.SocketAccessDenied` (EACCES or EPERM) and `.ConnectionRefused`
(ECONNREFUSED) when libcurl reports the cause. Other connection errors stay
`.Unavailable`. These failures keep the probe's `ProviderUnavailableError`
tag without printing the socket path. Container `.Missing` and HTTP failures
stay separate. A `.Timeout` is evidence about one attempt only. Cancellation
remains `.Cancelled` (exit 130). None proves a missing provider, an idle
runtime or an engine that failed a separate liveness ping.

The differential test compiles the Docker client and doctor diagnosis functions
and compares connection error tags and remediation categories against the same
private fixtures. The access case requires unprivileged Linux socket permissions.
This test excludes exact diagnostic wording, registry bootstrap and full reports.

## Coverage boundary

Tests use synthetic peers and pure plans on Linux x86-64. No live acceptance cells ran (0 of 12). Other architectures, macOS and Windows remain unverified. This implements portions of capabilities, list and inspect, with zero complete operations out of the 64 runtime operations. It excludes managed machines, endpoint discovery, named pipes, SSH, TCP/TLS, registry access, exec, logs, uploads, volumes, mutations and the full SDK diagnostic and remediation context.

## Synthetic lifecycle executable

`fixture.main` is a separate test program. The production-facing probe and libcurl transport still permit GET only. The fixture package uses the pure dependency scheduler without an FFI grant and receives only argument and standard I/O capabilities. It has no socket argument, Docker context, host target or real mutation executor. Its POST records are JSON messages to the test peer.

Run `./test.sh` on Linux with `readelf` to build all three executables and run their suites. To run only the lifecycle peer, build with `blood --frozen build fixture.main --release -o /tmp/provider-fixture` and run `python3 test_fixture.py /tmp/provider-fixture`. Use `./reference.sh` for the additional comparison with the repository TypeScript implementation.

### What the fixture models

- `fixture/plan.blood` constructs a closed Docker plan for app `demo` at `/synthetic`, with no data-root label. The fixed profiles are `single` (web), `pair` (healthy db before web) and `job` (db exits successfully before web). Each accepts `create`, `start` or `stop`. No caller-provided path, image, service name, mount or command is accepted. The two v5 create fingerprints are fixture inputs. The TypeScript comparison recomputes them with the reference request builder. The 1.48 feature floor is request metadata for gateway priority. It does not change the real transport's negotiated API.
- `fixture/ownership.blood` checks app, absolute root, service, optional owner, provider and legacy labels, exact data-root presence, full native ID, physical name and create fingerprint. Helpers, scratch and parked records are refused. These checks provide evidence within a synthetic snapshot only. They cannot authorize real actions.
- `fixture/execute.blood` preflights all targets, pins distinct IDs and rechecks observations. A create conflict requires fresh matching ownership. Start waits for up to three synthetic observations and rechecks dependencies around consumer startup. Stop runs in reverse dependency order. The fixture requires evidence of exit or confirms that a 404 really means absence. The exit check after 304 and the absence check after 404 are stricter than the ordinary TypeScript stop response contract.
- `fixture/peer.blood` exchanges one request and response at a time over pipes. Replies are capped at 64 KiB, including the newline. Cancellation is a synthetic reply. The parent test process enforces a five-second watchdog. A final commit decision counts changed services. The Python peer publishes its private copy only after validating that decision and a successful process exit. Failure, malformed input, cancellation or peer interruption discards the copy. No compensating engine requests are sent.

### Reference boundary

`lifecycle-reference.ts` compares the prepared Docker create request, status handling in `bringUp` with an in-memory engine, ownership checks, and the common start and stop operations. It checks selected request fields through full JSON object equality for shared POSTs and verifies fixture-only reads separately. Helper delivery and network setup in the reference are simulated. A synthetic transaction discards partial work on failure. Real Lando can retain partial resources and diagnostics. This fixture does not implement that recovery policy, real timers, optional dependency edges, helper delivery, persisted ownership receipts or authorization. None of the fixture tests add live matrix coverage.

See [HTTP transport footprint](HTTP.md) for the resolved Linux library accounting and candidate alternatives. The test executable is not shipped.

## Disposable execution service

The standalone `disposable` package has no I/O capabilities. Its typed input is an app ID, lexical root and 1–64 service specifications. The supported subset uses lowercase alphanumeric and hyphen names, precomputed v5 create fingerprints and one readiness condition per service. Dependencies must form a closed acyclic graph of required edges. No filesystem path is resolved. The caller is responsible for lowering a trusted app plan. A fingerprint is checked for format and consistency, never treated as proof of ownership.

- `prepare(App)` freezes a private sorted copy. `steps(Plan, Action)` returns detached steps in dependency order or reverse order. The pipe fixture uses this same planner. Its JSON inspection and compatibility rules stay separate.
- Inject a fresh `memory()` into `open(mut peer, app)`. One app occupies that private store. The returned opaque session holds the plan and a receipt with store identity, lease, revision and service IDs. No discovery, adoption or receipt import is supported.
- `execute(mut peer, mut session, action, control)` attempts create, start or stop. It checks every row before staging writes, including the app, root, service, fingerprint, lease and unique provider-issued ID. A completed dependency needs a fresh successful run. Failed stops block dependencies transitively while independent branches may still run.
- A successful call publishes the new store and receipt together and invalidates stale session copies on that store. Failure reports attempted services, zero committed changes and a typed reason. Retry uses the prior receipt. `dispose(mut peer, session)` checks admission before replacing the in-memory store. Values can be cloned into isolated snapshots. This consistency model provides no cross-process authority, persistent custody or real engine rollback.

`Control` injects failures by one-based attempted service and cancellation after a specified count of synthetic writes, including zero. Simulated health and completion observations count as writes. There is no asynchronous watcher. Failed starts stop the remaining serial plan. Scheduling does not model optional edges, concurrent branches or mixed conditions on one dependency.

`./test.sh` compiles the separate `schedule.main` driver and checks its exact traces offline. `./reference.sh` compares those traces with the TypeScript start and stop schedulers for failure, retry, blocked stop and successful stop. For a failed completion gate TypeScript reports changed work and a blocked consumer. The synthetic service discards its staged state and reports zero committed changes. The comparison covers attempted service order only. See [acceptance plan](ACCEPTANCE.md) for the future isolated engine requirements.

## Doctor provider selection

The capability-free `selection` package implements the provider selection part of
`lando doctor`. Pass a completed invocation snapshot to `selection.resolve`.
Map the parsed provider flag and decoded global `defaultProvider` directly.
The ordinary `core/src/cli/command-specs/meta-doctor.ts` path omits the Landofile
option, so pass `.Absent` there. Only supply it when the caller actually sets
`landofileProviderId`. Pass just the `LANDO_PROVIDER` field for each environment.
An explicit doctor environment takes precedence over captured global sources,
including disabled environment reads, then invocation data. Mark an unchecked
field `.Unknown`. Resolution fails with the missing source if the complete record
would require that field, even when a higher priority choice is known.

Use `selection.report` for the upstream `DoctorSelection` object. Use
`selection.rows` for the ordered selection fragments before redaction and
terminal escaping. Summary requires the registered provider ID. Preserve the
host's redaction and output policy before displaying any input. A selection
does not establish registration, engine availability, authorization or status.

Run `bash graph/reference.sh` with the pinned tools and populated offline Bun
cache to compare the compiled reader, schema and renderer against the native
package. The stdio caller is test-only. The root CLI still needs authoritative
configuration and invocation capture, registry and diagnostic probes, and
complete report assembly before routing doctor here.

The separately built Linux provider entry point supports explicit Docker
observation and guarded container inspection:

```
provider docker /absolute/socket doctor
provider docker /absolute/socket inspect-bound APP FULL_CONTAINER_ID ENGINE_FINGERPRINT
```

The caller chooses and authorizes the Unix socket for the invocation. These
operations use the built-in Docker adapter and skip ambient configuration and
plugin discovery. `doctor` emits one selected-provider finding, including an
optional legacy identity. Its exit code describes that finding. For
`inspect-bound`, use the 64-character lowercase fingerprint from a prior
Docker ID observation. The probe checks fresh info on the same configured
endpoint before and after app-scoped discovery and full-ID inspection. It
withholds the inspection if either identity observation is missing, ambiguous,
incompatible or changed. Existing inspection still checks the app and service
labels alongside the container ID. The fingerprint is based on the reported
daemon ID and survives a hostname or connection alias change. A copied daemon
ID or a change between observations can escape this check.

This observation applies the fresh-client and fingerprint principles from
upstream #4456. Snapshot image proof, durable publication binding, transaction
and volume generation checks, locks and revalidation at the point of removal
still require separate implementation. The root `lando doctor` route also
requires authoritative invocation configuration, registry inventory, host
endpoint admission, an outer deadline, and complete report assembly.
