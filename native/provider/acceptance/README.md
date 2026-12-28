# One-service lifecycle acceptance fixture

Run `./test.sh` here with Blood 0.0.26, Clang and Python 3.12 on Linux.
This standalone workspace is excluded from both product and provider builds.
It uses synthetic responses exclusively. No real engine was supplied or queried.

The Blood driver owns the Docker API 1.44 request sequence and the decision to
continue. It has only Stdio, accepts no runtime configuration, and uses bounded
JSON records over two pipes. The test supervisor runs it with an empty environment.
The Python bridge serializes each request as HTTP/1.1 on one anonymous Unix
socket pair. It binds the lease to the original two descriptors and their device
and inode identities, disables reconnect and supplies no listener, remote target,
credential source or Docker context. The in-process peer checks exact request
bodies and paths. The test also fails on DNS resolution or connection creation.

## What the test exercises

1. Allocate fresh random run and endpoint identifiers and a synthetic engine
   identity. Check the Linux rootless engine identity, empty container inventory
   and a preloaded Linux x64 image with the expected repository digest, config ID
   and no declared volumes. The test image reference comes from
   `plugins/service-lando/test/fixtures/minio-source.Dockerfile`. The simulated
   config ID is independent of the manifest digest. Nothing is pulled or built.
2. Request one uniquely named service running only `/bin/sleep 30` as UID/GID
   65534. Explicitly request no network, private IPC, dropped capabilities,
   no new privileges, a read-only root filesystem and a PID limit. No mounts,
   runtime input, shell, port mappings or privileged mode are requested.
3. Require a fresh 201 and a full lowercase ID. Reject conflicts. Before start,
   stop and removal, verify engine identity and inspect that exact ID for
   app, root, provider, service, endpoint, name, image, command, selected host
   settings, absence of mounts and expected state. Use only the returned ID.
4. Stop with a two-second grace period. Delete only after observed exit, without
   force or volume deletion. Verify the ID is absent and inventory is empty.
   The non-forced delete intentionally differs from the normal cleanup helper in
   `container-runtime/src/engine-api.ts`. The image path follows the escaping in
   `container-runtime/src/dialect.ts`.

A refusal or ambiguous reply ends the request sequence. The supervisor discards
the private peer. No adoption, compensating action against an uncertain target,
global cleanup or project repair exists. The tests include both rejected creation
and failures after a simulated transition has already occurred. Cancellation is
cooperative at response boundaries. A separate watchdog shuts down stalled HTTP
exchanges after five seconds and another limits the child to ten seconds.
The HTTP pair accepts only the fixture's bounded content-length framing and
bodyless 204/304 responses.

## Evidence boundary

The lease token correlates this process and its synthetic peer. It cannot attest
a VM, actual engine custody, an image's contents or application readiness.
The fixture does not implement arbitrary plans, network setup, helper delivery,
persistent recovery or live endpoint selection. Real acceptance requires the
separately reviewed runner and teardown guarantees in
[the isolation plan](../ACCEPTANCE.md#future-disposable-engine-run).
Never forward this test protocol to an ambient or shared daemon.

## Native integration contract

The `trial` package has an empty capability list. Its only injected service is
`trial.Peer`, with no default implementation. A consumer supplies one layer
for a single synthetic run and calls `trial.run(lease)`. Each invocation needs
a fresh peer and lease. The lease is a test input, not a grant of authority.

- The layer implements `exchange(request: trial.Request) -> trial.Reply fails { trial.Failure }`.
  Requests are opaque. Use `trial.operation(request)` for a typed operation or
  `trial.encode(request)` for the original pipe envelope. Only the scenario
  chooses routes, verbs, IDs and the create body.
- The adapter returns a typed endpoint, status, JSON value and cancellation flag
  or raises a typed failure. Adapters own the I/O deadline and framing bounds.
  Neither a retry nor a second peer is selected by the contract.
- `Verified` requires the full sequence, including the post-removal identity,
  absence and inventory checks. `Refused(cause)` ends before entering a write.
  `Unconfirmed { mutation, cause }` identifies the last write stage entered.
  This includes a rejected create and failures before the adapter can prove
  dispatch. It does not mean that a write took effect. Discard the synthetic
  peer on either failure. Never infer permission to retry from an outcome.

The Stdio layer in `driver/` preserves the original wire format and reduces
both failure variants to the existing discard reason. The independent
`memory/` consumer uses no host capabilities. Its release tests check the
16-operation order, zero calls on invalid admission, interruption at every
exchange, and the precise stage for conflict, endpoint replacement,
cancellation and a nonempty final inventory.
