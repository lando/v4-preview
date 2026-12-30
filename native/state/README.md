# Native state package

`state` owns Lando roots and derived paths, installation config, durable
versioned buckets, locks with shared/exclusive modes, declared transitions,
and the typed locations of every shared durable record.

## Roots and environment

`Env` is a snapshot of `KEY=VALUE` pairs. `paths.blood` resolves host and
platform defaults from that snapshot; `overlay.blood` ports friendly and
generic `LANDO_CONFIG__` overlays with conflict detection and whole-value
rules; `config.blood` reads `config.yml` and lexical `config.d/*.yml`,
merges layers, and resolves roots with source attribution.

`resolve_installation_view(tree)` applies the schema defaults (`telemetry.enabled`,
`landofileLoad.allowOutsideRoot`, `router.defaultDomain`, `router.portHelper`,
`tls.ca`, `outboundProxy`, `outboundRedirects`) and drops unknown keys as the
reference resolved view does; `config_view` and `config_get` use it.

## Locks

`lock.blood` implements the reference advisory protocol: `realpath` target or
sentinel resolution, no-follow open, sentinel checks (regular file, one link,
owner-only mode), nonblocking `flock`, identity re-check after acquire,
record write only for exclusive holders, unlink-if-current then unlock on
release, shared and exclusive modes, 5ms-to-20ms brief / 250ms operation
backoff, wait notices, nested-contention refusal, timeout with holder details,
and cancellation via callback. `LockHandle` is linear and has no id method;
release is mandatory and every failure path closes its descriptor.

```blood
pub enum LockMode { Shared, Exclusive }
pub enum LockWait { Brief, Operation }
pub enum LockLocation { Sentinel { path: str }, Target { path: str } }
pub struct LockOwner { pid, token, created_at_ms, resource, command, app }
pub struct LockOptions { mode, wait, timeout_ms: Option<u64>, refuse_on_contention }
pub enum LockError { Timeout, Busy, Unsafe, Io, Cancelled }
pub fn lock_acquire_with(location, owner, options, cancelled, on_wait) -> Result<LockHandle, LockError>
pub fn lock_acquire_simple(location, owner, options) -> Result<LockHandle, LockError>
pub fn lock_acquire(path, owner, timeout_ms) -> Result<LockHandle, LockError>
pub fn resolve_lock_path(location) -> Result<str, LockError>
pub fn peek_lock(path) -> Option<LockRecord>
pub fn LockHandle.release(move handle: LockHandle)
```

Scoped entry points bind the lock to its root and never expose the handle:

```blood
pub fn with_app_mutation<R>(paths: Paths, app: AppRef, use: (AppMutation) -> R)
    -> Result<R, LockError>
pub fn with_router_mutation<R>(paths: Paths, use: (RouterMutation) -> R)
    -> Result<R, LockError>
pub fn with_in_use<R>(paths: Paths, mode: InUseMode, use: () -> R)
    -> Result<R, LockError>
```

`AppMutation.installation()` and `RouterMutation.installation()` return the
`Paths` inside the held lock; callbacks cannot obtain the lock handle.

## Buckets

Buckets are created only by state-owned typed location functions and expose
only `read` and `mutate`, plus `transition`. Raw paths, envelope writes, and
caller-chosen policies are private.

```blood
pub fn Bucket.read(bucket: Bucket) -> Result<Option<Json>, StoreError>
pub fn Bucket.mutate(bucket: Bucket, change: (Option<Json>) -> Change)
    -> Result<Option<Json>, StoreError>
pub fn Bucket.update(bucket: Bucket, change: (Option<Json>) -> Result<Change, StoreError>)
    -> Result<Option<Json>, StoreError>
pub fn Bucket.transition(bucket, transitions, operation,
    state_of: (Option<Json>) -> str, next: (str, Option<Json>) -> Option<Json>)
    -> Result<TransitionOutcome, StoreError>
pub enum Change { Keep, Set(Json), Remove }
```

`mutate` and `transition` hold the bucket lock across read, callback and
write. `Keep` skips the write; `Remove` and a null transition payload unlink
the file instead of writing a tombstone. Corrupt-file quarantine happens only
under the lock. Text envelopes match the reference bytes: two-space JSON with
`version`, `writtenBy`, `data` and a trailing newline; binary buckets use the
`LSB1` magic plus big-endian version and compact payload. Native reads both
reference text and `LSB1` files. A newer version is refused unless the bucket
is a cache that discards newer records; older versions are refused rather
than silently misread (payload migrations remain with the owner package).

Typed locations:

```blood
pub fn applied_plan_bucket(paths, provider_plugin, app_id) -> Bucket
    // plugin-state/<plugin>/applied-plans/<appId>.json, v28, json, 0600, lock, corrupt fail
pub fn applied_plans_record_bucket(paths, provider_plugin) -> Bucket
    // plugin-state/<plugin>/applied-plans.json, v28
pub fn resource_ownership_bucket(paths, provider_plugin, owner_key) -> Bucket
    // plugin-state/<plugin>/resource-ownership/<ownerKey>.json, v4, json, 0600, lock, corrupt fail
pub fn app_data_identity_bucket(paths, owner_key) -> Bucket
    // app-data-identity/<ownerKey>.json, v2, json, lock, corrupt fail
pub fn volume_initialization_bucket(paths, coordination_key) -> Bucket
    // volume-initialization/<sha256(key)>.json, v3, json, lock, corrupt fail
pub fn credential_failures_bucket(paths, owner_key) -> Bucket
    // credential-convergence-failures/<ownerKey>.json, v1, json, lock, corrupt fail
pub fn project_approval_bucket(paths) -> Bucket  // user config host-approvals.json, v3, 0600
pub fn plugin_consent_bucket(paths) -> Bucket    // user config native-plugin-consent.json, v1, 0600
pub fn readiness_path(paths) -> str              // setup/readiness.json
pub fn setup_state_path(paths) -> str            // providers/provider-lando/setup-state.json
pub fn setup_plugin_state_dir(paths) -> str      // plugin-state/@lando/provider-lando
pub fn plugin_state_root(paths, plugin_id) -> str
pub fn app_mutation_key(app: AppRef, canonical_root: str) -> str
```

Consent buckets read through a verified regular descriptor without following
links. They require an owner and mode proof, refuse ambiguous or corrupt
JSON, and lock only mutations. `Bucket.update` lets the package owner refuse
an update without writing when the payload or its current inputs fail review.

App mutation locks canonicalize a missing app root through its nearest existing
parent and refuse dangling symlinks. The key is
`app-<sha256(canonicalRoot)>` for a user app and `app-<sha256(id\0canonical)>`
for scratch and global identities. User and scratch locks live under
`<userDataRoot>/operation-locks/`, the global app lock lives under
`<dirname(globalRoot)>/.lando-global-<key>/<key>.lck`, and the global policy
lock lives under `<dirname(policy)>/operation-locks/<key>.lck`. Same-process
nested acquisition of a held key reuses the outer lock instead of deadlocking.
Router mutation uses `plugin-state/@lando/proxy-traefik/locks/routes.lock.lck`,
and in-use uses `in-use.lck` shared by commands and exclusive for uninstall.
