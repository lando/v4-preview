# provider_runtime

Native container provider for `plan.AppPlan` on Podman (libpod v6 routes) and
Docker. This package lives at `native/provider/runtime` and is named
`provider_runtime` while the staged `provider` package still serves CLI
read-only observation.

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
    pub acquisition_root: Option<str> = .None
}
pub fn Runtime.new(dialect: Dialect, socket: str, data_root: str, cache_root: str,
    helper_root: Option<str>, acquisition_root: Option<str>) -> Runtime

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
    Http { operation: str, status: u64, body: str },
    Refused { message: str },
    MissingService { service: str },
    Io { operation: str, path: str },
    InvalidPlan { message: str },
    InvalidJson { operation: str },
    State { operation: str, message: str, remediation: str },
    Unsupported { feature: str },
}

pub struct ApplyReport {
    pub services: Vec<str>       // planned services that are running/completed, in start order
    pub created: Vec<str>        // services whose container was created or replaced
    pub reused: Vec<str>         // services whose owned container was kept
    pub started: Vec<str>        // services started or restarted
}
pub struct StopReport { pub stopped: Vec<str> }
pub struct RemoveReport { pub containers: u64, pub networks: u64, pub volumes: u64 }

// Mutating calls take the caller-held app lock handle (state package type) and
// must not acquire or release it. Preflight refuses bad input before mutation.
pub fn apply(client: Client, executable: plan.ExecutablePlan,
    lock: state.LockHandle, token: CancelToken) -> ApplyReport fails { Failure }

pub fn stop(client: Client, record: plan.AppliedAppPlan,
    lock: state.LockHandle, token: CancelToken) -> StopReport fails { Failure }

pub fn remove(client: Client, record: plan.AppliedAppPlan,
    lock: state.LockHandle, token: CancelToken, volumes: bool) -> RemoveReport fails { Failure }

pub struct ReconcileFailure { pub network: str, pub reason: str }
pub struct ReconcileReport { pub failed: Vec<ReconcileFailure> }
pub fn reconcile_app_networks(client: Client, plan: plan.AppPlanBase, service: str,
    apps: Vec<plan.AppPlanBase>, aliases: Vec<str>,
    lock: state.LockHandle, token: CancelToken) -> ReconcileReport fails { Failure }

// Observation does not require a desired plan; ownership labels filter rows.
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
pub fn observe(client: Client, target: ObserveTarget, token: CancelToken)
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
pub fn exec_command(client: Client, record: plan.AppliedAppPlan, service: str,
    argv: Vec<str>, options: ExecOptions, token: CancelToken) -> ExecResult fails { Failure }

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
pub fn open_log_stream(client: Client, record: plan.AppliedAppPlan,
    options: LogOptions, token: CancelToken) -> LogStream fails { Failure }
pub fn LogStream.next(mut stream: LogStream) -> Option<LogLine> fails { Failure }
pub fn LogStream.close(move stream: LogStream)

// Durable applied-plan records shared with the reference CLI.
pub enum AppliedResolution { Exact, Ancestor }
pub fn resolve_applied_plan(root: str, provider: Option<str>, mode: AppliedResolution)
    -> Option<plan.AppliedAppPlan> fails { Failure }
pub fn list_applied() -> Vec<plan.AppliedAppPlan> fails { Failure }
```

Provider functions are effectful services. `apply`, `stop`, `remove` and
`reconcile_app_networks` need `{ state.LockHandle? no: caller supplies it,
std.sys.Fs, std.sys.Unix, std.sys.Net, std.sys.Poll, std.sys.Random,
std.sys.Clock }`; build acquisition needs `acquire.Sources` (the narrow
`acquire` service published by the net owner: `Sources.file/archive/release`
returning a linear `Snapshot`). `observe`, `exec_command` and the log stream
need `{ std.sys.Fs, std.sys.Unix, std.sys.Net, std.sys.Poll }` and
`exec_command` also `{ std.sys.Clock }`.

## Module responsibilities

- `model.blood`: pure naming, labels, network membership, store selectors and
  ownership predicates.
- `client.blood`: engine HTTP request wrappers, label decoding, helper
  directory preparation, tar writer.
- `resources.blood`: network/volume ensure, image inspect/pull, derived builds.
- `lower.blood`: pure lowering of `plan.AppPlanBase` plus image facts and
  prepared file copies to typed create requests (no engine I/O), plus the
  create fingerprint and healthcheck encoding.
- `runtime.blood`: create/replace/start, dependency order, health/completion
  gates, app-phase steps, cancellation rollback, apply/stop.
- `ops.blood`: exec, logs, removal, observation.
- `records.blood`: durable applied plans, ownership receipts, build results,
  resolution and listing through the `state` package.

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
  records refuse mutation with the reference error.
