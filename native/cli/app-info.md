# Scoped app info

The JSON app info entry point admits a pinned canonical static project.
Its startup profile requires absent configuration, cache and plugin
roots. The canonical data root may be absent or an owned directory
without installed plugins. Named environment and secret inputs, binds,
hooks, local overrides and unknown configuration refuse before endpoint
acquisition. Endpoint overrides are inert.

For Docker the root adapter verifies the same private rootless Unix socket
as doctor. The current cwd descriptor must match the device and inode in
the pinned canonical source header. Source, startup roots, socket metadata
and the monotonic budget are rechecked before output. These observations
share doctor's pathname replacement limitations.

The bounded Docker app reader verifies a stable engine identity and
checks the app, project root and configured data root labels. This route
has no validated applied record. It uses ObserveSelected and describes
results only as selected-endpoint observations. An empty service array
means that endpoint reported no matching rows. It does not establish
absence on other engines or app state in persisted records. Only declared
service names and projected status fields appear in the result. No
container identifiers, fingerprints, socket paths or raw replies are exposed.

The captured Podman case retains ProviderUnavailableError for capabilities
with exit status 1. Its native message omits the socket path and nested
transport cause because no Podman endpoint was contacted.

Podman uses `$XDG_RUNTIME_DIR/podman/podman.sock` under the admitted
private runtime directory. The host retains and rechecks the owned Podman
directory descriptor and socket metadata. Endpoint override names refuse
the Podman read. Docker diagnostics and app reads keep their existing
endpoint selection. The Podman reader requires rootless server evidence
and checks its private tuple across the bounded observation. This weak
evidence supports only selected-endpoint service rows. It cannot satisfy
a recorded fingerprint or prove applied ownership or storage continuity.

When the admitted data root is verified absent, type-only projects using
the literal selectors `node:22`, `postgres:17`, and `redis:7` also get
desired service metadata in declaration order. A single service is primary.
In a multi-service project, `web` is primary when declared, and otherwise
no service is primary. A listed service retains its projected
runtime state. A declared service omitted by the filtered list has
`runtimeObserved: false` and `status: unknown`. TypeScript inspects those
services by canonical name and can distinguish a confirmed 404. Other static types keep the narrower selected list.

An existing data root can also qualify desired metadata for a single
stock `node:22` service with explicit Podman selection. When a plugin-state
chain is present, the isolated startup boundary and bounded v28 reader must
match the bounded stock record structure for this project, data root and
service. This check does not compare complete plans.
Missing and empty records keep the narrower selected list. Uncertain,
foreign or stamped records refuse this profile before connecting. The
source, boundary and opaque record are resampled after the transport.
Matching samples provide change detection, with the same observational
race limitation as socket rechecks. The matching record narrows admission
only. Service metadata comes from the current authored project, and
runtime status comes from the selected endpoint. The result exposes
neither receipt content nor applied-state ownership.

## Selected services

`lando app:info --format=json --service web` inspects an explicitly selected,
declared service in the type-only Node 22 scope with a verified absent data
root. Repeat `--service` or `-s` to select more services. Rows are deduplicated
and reported in declaration order. Selectors outside the static plan are
unsupported. Upstream can also resolve leftovers from an owning provider.

The reader checks the selected engine, reads the scoped list, inspects only
selected canonical names by their matching full IDs, and rechecks the engine.
The inspect must confirm the full ID, canonical name and app scope. One
invocation budget bounds the entire read. The API uses the existing scoped
GET routes and retains only projected state fields. It does not read logs,
project runtime environment values or establish an applied binding.

A missing list row or full-ID inspect 404 leaves the row unknown. A stale list
state never supplies the selected status. Health verdicts and parked evidence
apply only while running. Podman health also requires systemd scheduling
in both engine observations. A safe integer exit code and positive OOM flag
apply only after exit. Health timestamps, readiness, routes, mounts and file
sync are outside this projection.

The unselected comparison uses upstream `60e23e3d291560c759132309bcd944f490513622`
with frozen Bun dependencies and generated CLI modules. Build the reference
with `bun build --compile core/bin/lando.ts --outfile <reference>`.
Run `python3 -B native/test-app-info-parity.py <native> <reference>`.
The reference is a compile-only CLI without release helper packaging.
The test opts only the TypeScript invocations into its test socket
overrides. Native uses the canonical private Docker or Podman endpoint.
It compares metadata and listed states for both providers, including a
mixed project, a single database, and a multi-service project without
`web`. A registry-supported but unverified version retains the narrower
observation. Created, exited,
dead and removing map to stopped. Running, paused and restarting retain
their names. An opaque listed state maps to unknown with runtime evidence.
An unlisted service remains unknown without runtime evidence. The
TypeScript fixture returns a 404 for its per-service inspection, which
produces stopped there. Native does not emit TypeScript's planned
connections, routes, mounts or file sync fields.

Pass `--stock-writer <executable>` with the compiled pinned upstream
`upstream-ts/write-stock-node.ts` to also test actual planner-generated
v28 records. The additional cases compare the same existing public
metadata and listed status fields, assert zero requests for invalid
records and test byte-identical receipt replacement during the read.

Run `python3 -B native/test-app-info-selected.py <native> <reference>` using
the TypeScript source from Blood base
`0e7b81b36630b5a6c2adfda8ccf68e84a3d2da86` for the selected-service comparison.
It checks stale list state, authoritative status, health and parked evidence,
safe exit facts, exact request order, identity refusals and output redaction.
Pass the same `--stock-writer` to verify that an authentic v28 receipt does not
admit a selected request.
