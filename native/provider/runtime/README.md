# provider_runtime

Native container provider for `plan.AppPlan` on Podman (libpod v6 routes) and
Docker. This package lives at `native/provider/runtime` and is named
`provider_runtime` while the staged `provider` package still serves CLI
read-only observation.

## Engine request comparison

`native/test.sh` runs the fixed Docker and Podman recorder cases: a cold apply
pulls the image, provisions two networks and one volume, creates a container,
uploads its environment, and starts it. Docker must attach the second network
before starting. A warm apply must not pull or recreate the container.

For a larger comparison, build `provider_dev.main`, then run this from `native/`
on Linux with Bun, Python and Bubblewrap:

```sh
.local/blood/blood --frozen build provider_dev.main --release -o /tmp/opencode/provider_dev
python3 -B provider/runtime/test-requests.py \
  --oracle /path/to/bootstrapped/typescript-checkout \
  --probe /tmp/opencode/provider_dev \
  --lifecycle \
  --output /tmp/opencode/new-wire-run \
  /path/to/docs-corpus /path/to/generated-corpus
```

Each corpus contains `apps/<fixture>/` and can supply stored planner results at
`o/<fixture>.json`. Otherwise the script runs the reference planner. Each
provider receives the same projected desired plan, with the provider selected by
the test dialect. The script opens fresh recording sockets and uses separate
host state for each side. It does not start either engine, run application
processes, execute hooks, or verify the behavior of an engine. The oracle
checkout is linked read-only. `--lifecycle` records restart, stop, destroy
with data kept, and destroy, using the engine state from an earlier apply.
These are provider operations, not comparisons of CLI hooks or route serving.
The sandbox disables IP networking. Use `--pinned-file-cache` with a verified
`sources/file` directory to seed the same source cache on both sides.

The output contains each command's result, the exact ordered method, path,
query and base64 body, and a normalized diff. Each side assigns a symbol to
valid per-run identifiers in encounter order and reuses the symbol in later
phases. This includes volume-instance UUIDs and numeric ports only for
unpinned publications. Archive comparisons retain entry order, ownership,
modes and content digests but ignore header mtime. Fingerprints, authored
labels, port allocation mode, and request order still compare literally.
Keep the output private: it can contain environment values, source archives
and credentials.

Reference planner refusals also run the native CLI with an unavailable engine
in the sandbox. Reaching provider selection is reported separately from a
native refusal; it does not prove the app would start. The recorder accepts the
BuildKit transport upgrade without running BuildKit, and services container
waits from recorded state transitions. It does not run application health
checks, fetch remote build inputs, or offer BuildKit credentials. A missing
phase, truly unsupported endpoint or timed-out command is not parity.

The fixed comparison does not assert HTTP byte equality. At this seam:

| Difference | Reason |
| --- | --- |
| Docker `/v1.43` versus `/v1.44` | The providers still use different base API prefixes, retained in the trace. Native now carries `GwPriority: 1` on Docker's create-time endpoint and raises that request to 1.48 when the engine advertises support. |
| Extra engine identity and resource reads; image read order | Native checks the engine for each checked phase and verifies existing ownership before mutation. The reference also lists labeled containers for convergence and inspects images again for create-time defaults. The reference can prepare independent image pulls concurrently. |
| Network ordering, Podman shared-network endpoint and body | Native ensures the shared network first and uses native Libpod bridge creation with DNS and a metric. The reference creates the private bridge first and uses the compatible create endpoint for the shared bridge. The recorder does not establish that their network defaults are interchangeable. |
| Volume inspect/create order | For current plans the reference tries idempotent create first. Native inspects before creating to verify an existing volume's ownership. The raw run still records each fresh generation UUID. |
| Container start and Docker network target spelling | Native uses an inspected container ID and the network name. The reference uses the verified network ID when available and may start a container by name. Keep native's inspected-ID ownership check. Docker now attaches the network before start on both sides. |
| Environment archive bytes | Native writes `_` literally to match the reference snapshot encoder. Header timestamps are excluded from the decoded comparison; environment payload bytes are not. |
| Dynamic host port | In `landofile-convert-from-lando-3-9`, the reference probes a host port and sends it to the engine. Native sends an empty `HostPort` and lets the engine allocate atomically. Choosing a number on the host without the reference's collision retries would introduce a bind race, so these requests still differ. |
| Derived-service image builds | Native now uses the same artifact preparation for a source service and its derived services (for example, `services-derived-services-0`), preserving each derived service's own command. Docker build-session and staging traffic can still differ. |
| App-phase execution, completion probes, and build requests | Native applies app steps service by service and polls completion by inspect. Reference build steps run in a separate scheduler and its completion requests use the engine's `wait` endpoint. BuildKit sessions, staged builds, missing build folders and remote acquisitions must be distinguished from a successfully uploaded and built context. |
| Refused create settings, mounts, environment or build inputs | Native fails closed on unsupported Compose/create settings, unbound external networks, missing strict bind sources, unresolved environment and unsupported or unavailable acquisitions. These cases are not parity, even if the reference can proceed further. |

## Public API (stable; only additive changes after this commit)

```blood
namespace provider_runtime

pub enum Dialect { Podman, Docker }

pub struct Runtime {
    pub dialect: Dialect
    pub socket: str
    pub data_root: str = ""
    pub cache_root: str = ""
    pub helper_root: Option<str> = .None
    pub core_version: str = "4.0.0-dev+native"
}
pub fn Runtime.new(dialect: Dialect, socket: str, data_root: str, cache_root: str,
    helper_root: Option<str>) -> Runtime

pub struct EngineIdentity { pub fingerprint: str, pub endpoint: str }
pub struct CheckedEngine { /* resolved endpoint, dialect, fingerprint, generation */ }
pub fn open_engine(runtime: Runtime, expected: Option<EngineIdentity>, token: CancelToken)
    -> CheckedEngine fails { Failure }

pub struct Client { pub runtime: Runtime }

// Cancellation: cancel_fd is the read end of a pipe, socketpair or signalfd;
// readability, EOF or error cancels the exchange promptly. deadline_ms is a
// relative total budget (0 = none). The provider never closes cancel_fd.
pub struct CancelToken {
    pub cancel_fd: i32 = -1
    pub deadline_ms: u64 = 0
}
pub fn CancelToken.none() -> CancelToken

pub enum Failure {
    Transport { operation: str, reason: engineapi.Failure },
    Http { operation: str, status: u64 },
    ImageTransfer { operation: str },
    ArtifactBuild { provider: str, service: str, message: str, remediation: str },
    Refused { message: str },
    MissingService { service: str },
    Io { operation: str, path: str },
    InvalidPlan { message: str },
    InvalidJson { operation: str },
    State { operation: str, message: str, remediation: str },
    Unsupported { feature: str },
}

pub struct StopReport { pub stopped: Vec<str> }
pub struct RemoveReport { pub containers: u64, pub networks: u64, pub volumes: u64 }

// Mutating calls take the caller-held AppMutation (from state.with_app_mutation)
// and must not acquire or release it. Engine POST/DELETE stay private; they
// accept only opaque OwnedContainer / OwnedNetwork ids (or a volume name with
// its generation). Teardown uses VerifiedAppliedTarget, not a fresh desired plan.
pub struct OwnedContainer { /* opaque native id */ }
pub struct OwnedNetwork { /* opaque native id */ }
pub struct OwnedVolume { /* name + generation */ }
pub struct PreparedApply { /* checked engine, preflighted plan, and realized images */ }
pub struct ApplyOutcome {
    pub services: Vec<str>
    pub created: Vec<str>
    pub reused: Vec<str>
    pub started: Vec<str>
}
pub struct VerifiedAppliedTarget { /* applied topology under the lock */ }

pub fn prepare(engine: CheckedEngine, locked: state.AppMutation, desired: plan.ExecutablePlan,
    token: CancelToken, move secrets: Option<trust.BuildSecretAccess>) -> PreparedApply fails { Failure }
pub fn apply(locked: state.AppMutation, prepared: PreparedApply,
    token: CancelToken) -> ApplyOutcome fails { Failure }
pub fn verify_applied(engine: CheckedEngine, locked: state.AppMutation, record: plan.AppliedAppPlan,
    token: CancelToken) -> VerifiedAppliedTarget fails { Failure }
pub fn stop(engine: CheckedEngine, locked: state.AppMutation, target: VerifiedAppliedTarget,
    token: CancelToken) -> StopReport fails { Failure }
pub fn restart_running(engine: CheckedEngine, locked: state.AppMutation, provider_id: str, service: str,
    token: CancelToken) -> bool fails { Failure }
pub fn remove(engine: CheckedEngine, locked: state.AppMutation, target: VerifiedAppliedTarget,
    token: CancelToken, volumes: bool) -> RemoveReport fails { Failure }

pub struct ReconcileFailure { pub network: str, pub reason: str }
pub struct ReconcileReport { pub failed: Vec<ReconcileFailure> }
pub fn reconcile_app_networks(engine: CheckedEngine, locked: state.AppMutation, plan: plan.AppPlanBase, service: str,
    apps: Vec<plan.AppPlanBase>, aliases: Vec<str>,
    token: CancelToken) -> ReconcileReport fails { Failure }

// Observation does not require a desired plan; both list and inspect must match the scope.
pub struct ObserveTarget {
    pub app: str
    pub app_root: Option<str> = .None
    pub data_root: Option<str> = .None
    pub service: Option<str> = .None
    pub container_id: Option<str> = .None
}
pub struct ServiceObservation {
    pub service: str
    pub container_id: str
    pub container_name: str
    pub status: str
    pub running: bool
    pub health: Option<str> = .None
    pub exit_code: Option<i64> = .None
    pub started_at: Option<str> = .None
    pub finished_at: Option<str> = .None
}
pub fn observe(engine: CheckedEngine, target: ObserveTarget, token: CancelToken)
    -> Vec<ServiceObservation> fails { Failure }

pub struct ExecOptions {
    pub stdin: Vec<u8> = []
    pub user: Option<str> = .None
    pub cwd: Option<str> = .None
    pub env: Vec<(str, str)> = []
    pub tty: bool = false
    pub rows: u64 = 0
    pub cols: u64 = 0
}
pub struct ExecResult { pub exit_code: i64, pub stdout: str, pub stderr: str }
pub fn exec_command(engine: CheckedEngine, record: plan.AppliedAppPlan, service: str,
    argv: Vec<str>, options: ExecOptions, token: CancelToken) -> ExecResult fails { Failure }

// Streaming exec/logs (published for blood-ws/run). Bytes in and out, bounded
// reads/writes, CancelToken, exit via finish, resize while the session is open.
pub struct ExecSpec {
    pub argv: Vec<str>
    pub user: Option<str> = .None
    pub cwd: Option<str> = .None
    pub env: Vec<(str, str)> = []
    pub tty: bool = false
    pub rows: u64 = 0
    pub cols: u64 = 0
    pub attach_stdin: bool = true
}
pub struct ExecChunk { pub channel: str, pub bytes: Vec<u8> }
pub struct ExecExit { pub exit_code: i64 }
pub linear struct ExecStream { ... }
pub fn own_container(engine: CheckedEngine, record: plan.AppliedAppPlan, service: str,
    token: CancelToken) -> OwnedContainer fails { Failure }
pub fn open_exec(engine: CheckedEngine, target: OwnedContainer, spec: ExecSpec,
    token: CancelToken) -> ExecStream fails { Failure }
pub fn ExecStream.write(mut stream: ExecStream, bytes: Vec<u8>) -> u64 fails { Failure }
pub fn ExecStream.end_stdin(mut stream: ExecStream)
pub enum ExecRead { Data(ExecChunk), Idle, Eof }
pub fn ExecStream.read(mut stream: ExecStream, max: u64) -> ExecRead fails { Failure }
pub fn ExecStream.resize(mut stream: ExecStream, cols: u64, rows: u64) fails { Failure }
pub fn ExecStream.finish(move stream: ExecStream) -> ExecExit fails { Failure }
pub fn ExecStream.close(move stream: ExecStream)

pub struct LogTarget { pub service: str, pub container: OwnedContainer }
pub fn open_logs(engine: CheckedEngine, target: LogTarget, options: LogOptions,
    token: CancelToken) -> LogStream fails { Failure }

pub struct LogOptions {
    pub services: Vec<str> = []
    pub follow: bool = false
    pub timestamps: bool = false
    pub tail: Option<i64> = .None
    pub since: Option<str> = .None
}
pub struct LogLine {
    pub service: str
    pub stream: str          // "stdout" | "stderr"
    pub timestamp: Option<str> = .None
    pub line: str
}
pub linear struct LogStream { ... }
pub fn open_log_stream(engine: CheckedEngine, record: plan.AppliedAppPlan,
    options: LogOptions, token: CancelToken) -> LogStream fails { Failure }
pub fn LogStream.next(mut stream: LogStream) -> Option<LogLine> fails { Failure }
pub fn LogStream.close(move stream: LogStream)

// Durable applied-plan records shared with the reference CLI.
pub enum AppliedResolution { Exact, Ancestor }
pub fn resolve_applied_plan(paths: state.Paths, root: str, provider: Option<str>, mode: AppliedResolution)
    -> Option<plan.AppliedAppPlan> fails { Failure }
pub fn list_applied(paths: state.Paths, provider: str) -> Vec<plan.AppliedAppPlan> fails { Failure }
```

`prepare` pulls and builds on the checked engine, reporting stages through
`ImageProgress` without exposing daemon output. It does not create app resources.
For restart, complete preparation under the app lock before stopping services,
then pass that proof to `apply`.

`restart_running` reads the applied plan under the app mutation lock and
restarts only the exact owned container ID it inspected as running. Like the
reference, it cannot serialize an inspect and restart against clients that
operate directly on the engine without taking the app lock.

The helper bind is the reference's stable `tool-downloads/container-helper/linux-<arch>`
directory. Immutable helper binaries live below it by digest; shared role links
and stable shims live at the architecture level. Changing the bind root changes
the create fingerprint; changing the binary digest does not.

For mixed-CLI runs, use the same core version stamp in both binaries. The
reference includes that stamp in image and app-step build keys. The standalone
`provider_dev` probe takes it from `LANDO_CORE_VERSION`.

The Linux managed Podman endpoint is checked against its launch record,
installed executable, storage arguments, socket inode, and peer credentials.
The serving PID may be the launcher's rootless re-exec child. Native rechecks
both process start times and the launch and socket evidence before mutation,
and matches the connected peer before any request bytes go over the socket.
This path sends no `/info` or `/version` requests. External endpoints still
use their daemon-reported identity. Provider entry points which open or
reverify an engine need `std.sys.Fs` for the managed proof.

Provider functions are effectful services. `prepare`, `apply`, `stop`, `remove`
and `reconcile_app_networks` take `state.AppMutation` from
`state.with_app_mutation` and need `{ std.sys.Fs, std.sys.Unix, std.sys.Net,
std.sys.Poll, std.sys.Random, std.sys.Clock }` as they use the engine; they
must not acquire or release the app lock. Build acquisition needs
`acquire.Sources` (the narrow `acquire` service published by the net owner:
`Sources.file`, `Sources.git` and `Sources.exact_npm` return linear snapshots
held until the build finishes, then consumed by `Sources.release`). `observe`,
`exec_command` and the log stream need `{ std.sys.Fs, std.sys.Unix, std.sys.Net,
std.sys.Poll }` and `exec_command` also `{ std.sys.Clock }`.

## Module responsibilities

- `model.blood`: pure naming, labels, network membership, store selectors and
  ownership predicates.
- `client.blood`: engine HTTP request wrappers, label decoding, helper
  directory preparation, tar writer.
- `resources.blood`: network/volume ensure, image inspect/pull and build dispatch.
- `build-inputs.blood` and `build-pack.blood`: acquire sources after an image
  cache miss, verify the bytes in the upload and emit each step's `COPY` instructions.
- `lower.blood`: pure lowering of `plan.AppPlanBase` plus image facts and
  prepared file copies to typed create requests (no engine I/O), plus the
  create fingerprint and healthcheck encoding.
- `runtime.blood`: create/replace/start, dependency order, health/completion
  gates, app-phase steps, cancellation rollback, apply/stop.
- `ops.blood`: exec, logs, removal, observation.
- `applied-records.blood`, `ownership-records.blood`, `build-records.blood`:
  reference-compatible records through the `state` package.

## Semantics

- **Ownership**: stop, replace and remove inspect labels before mutating.
  Container, network and volume labels must match app id, app root, data root,
  owner key and (volumes) selector. A missing/foreign proof is `Refused` before
  any destructive call.
- **Strict binds**: a bind with `createHostPath: false` whose source is missing
  is refused before any mutation; the engine must never create a directory in
  its place.
- **Router networks**: removal disconnects only containers labelled as the
  global app (`dev.lando.app=global`) from an app network before deleting it.
  `reconcile_app_networks` converges one service container onto the app
  networks named by `apps` with the given aliases and leaves other apps'
  networks alone.
- **Cancellation**: one `CancelToken` (wired from the CLI's `ops.Cancel`
  service to a pollable descriptor) stops pulls, builds, exec and log follows.
  A cancelled apply removes containers it created in that attempt.
- **App build steps**: string commands run `sh -c`, argv arrays exec directly,
  and provider command spec objects `{command, cwd?, env?, stdin?, tty?}` are
  honoured. Any other form fails preflight by step id before mutation.
- **Compose knobs**: all preserved Compose knobs are lowered into typed create
  request fields or refused by knob name before mutation; no knob is silently
  dropped.
- **Durable records**: applied plans, ownership receipts and build results use
  the reference JSON/LSB1 shapes under the `state` roots. Unreadable or newer
  ownership or applied records refuse mutation. `apply` records ownership
  before mutation and writes the realized plan on success; callers must not
  overwrite it with a desired plan. Composition supplies the core version on
  `Runtime.core_version` so both CLIs produce the same build keys.
