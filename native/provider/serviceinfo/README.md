# Service observations for `lando info`

`serviceinfo.project(policy, run)` is a pure Blood 0.0.26 package function. It returns the
service status, health state, readiness state and source, plus ordered CLI health, readiness
and positive restart fields. Both the interactive and plain renderers in
`core/src/cli/commands/info-render.ts` consume these field groups. A caller assembling
a full row must insert any stop fields before restarts.

Supply one normalized run and the resolved plan for the same service. The caller must
establish identity, scheduler capability, completion intent and effective process user.
Use `serviceUser` for a resolved project or service user and omit it for image defaults.
`readinessUser` overrides it for an explicit service readiness probe. These usernames
are displayed. Supply only public container identities. When readiness is unset, use
`Unrecorded` and `Service` and the healthcheck policy is inherited.

- `Matched` requires evidence binding the observation to this service, including a
  confirmed absence. A matched unknown engine state stays unknown.
- `Unverified` suppresses state, verdict and restarts while retaining plan-derived
  information such as disabled monitoring. Use `Unknown` for missing runtime data.
- `Conflict` fails with `Identity`. Contradictory details, unsafe integers, invalid
  user syntax and unsupported policy combinations also fail.

No endpoint, ownership authorization, probe execution or transport is bound.
The caller must validate the full probe plan separately. This slice omits timestamps,
parked and exit annotations, OOM details, addresses, styling and the full info document.
It is outside the root product workspace.

From `native/provider`, run `blood --frozen test --release` and `bash graph/reference.sh`
with the locked Bun dependencies cached. The latter stages a test-only stdin caller
for generated records and compiles upstream runtime normalization, SDK schema validation,
engine state and observation projection, and the actual CLI probe and restart renderers.
Its synthetic cases compare exact fields and separately check refusals and suppression.

## Synthetic inspect input

Call `normalize(expected, body, completionIntent)?` then `project(policy, run)?`.
The first step accepts a supplied successful inspect body up to 32 KiB, with
unique decoded keys and nesting depth at most 16. It mirrors the read-only
`lib/inspect.blood` schema without linking the transport. No list row is supplied.
Unknown state stays unknown. An inspect body cannot establish absence.

The caller supplies the independently selected full lowercase container ID, app,
absolute POSIX root, service and provider. Optional owner and data-root labels
must agree with the supplied scope, including presence. Missing required evidence
returns an unverified run without status details, health, restart or exit evidence.
Contradictions, alternate ID, helper role and scratch markers are refused.
This deliberately narrower local policy can exclude legitimate older containers.
A match means these fields agree. It proves neither endpoint provenance nor
ownership and confers no permission. No owner key is computed here.

The compiled comparison uses `container-runtime/src/run-observation.ts` on
synthetic states and compares the projected native result with the engine and
CLI readers above. The binding and ambiguity cases are local controls.
The raw reader omits malformed restart counts and rejects unsafe exited codes.
It discards health logs, environment, paths, labels, OOM and parked details.
It never executes a check or infers readiness. No live platform was exercised.

## Stop and keep, serial dry run

`projectStops(nodes)` accepts a closed, already selected plan in declaration order.
Each `StopCase` supplies an independent expected identity, effective dependencies
from the running record, and private before/stop/after replies. Resolve recorded
versus desired dependencies upstream. All edges order stops, including optional
start edges. No label proves authority. No engine client, URL, callback, clock
or executable operation is part of the package.

The local reference is lando/v4-preview at
`8dbb7d35f7a74062b06413882f900f4e0f7da4a0`. Run `bash graph/reference.sh`
from native/provider. The compiled comparator in stops.mjs calls
`container-runtime/src/service-stop-schedule.ts` at concurrency one with
`stopContainer` from `container-runtime/src/stop-container.ts`. An injected
in-memory API checks the method and path for each synthetic ID and returns only
supplied evidence. It compares the ordered requests, reverse-plan outcomes,
blockers and shutdown reasons. It uses the actual grace and deadline readers
to check seconds, without exercising timers.

| Phase | Symbolic request for the expected full ID | Evidence |
| --- | --- | --- |
| Before | GET /containers/{id}/json | 404 ends as absent. A matching inspection supplies grace. |
| Stop | POST /containers/{id}/stop | 404 ends as absent. Other replies require a final observation. |
| After | GET /containers/{id}/json | Record exit, absence, unavailability, failed inspection or lack of exit evidence. |

A 204 or 304 lets dependencies proceed even without proof of exit. Other stop
errors settle successfully only on observed exit. Failed services block their
prerequisites while unrelated branches proceed. Cycles switch the whole plan to
reverse declaration order and stop at the first failure. Request order and
result order can differ. An interrupt ends the trace immediately. The upstream
effect propagates interruption. Retaining partial results is local behavior.
A final Stop request with no stopStatus is unconfirmed. Interrupted or refused
final inspection keeps the answer code without asserting shutdown. No retry,
cleanup or rollback is implied. Omitted services after interruption were never
attempted. An interrupt only applies if its named phase is reached.

Local limits are 1–32 services, unique lowercase ASCII alphanumeric names with
at least one letter and at most 63 bytes, unique full IDs, one shared app/root/
provider/owner/data-root scope, and no duplicate, missing or self edges.
The same bounded inspection and identity checks apply to both 200 responses.
Unlike the reference, unread initial identity or conflicting evidence halts
the projection. The test caller accepts at most 128 KiB total. Unused scripted
responses are placeholders. Cancellation is modeled by Effect interruption
during a selected request. Network failures, real deadlines, parallel scheduling,
record selection, removal, restart, platform qualification and live custody
remain outside this comparison. A separate disposable VM with independently
verified endpoint and resource custody, explicit admission and teardown would
be required for live qualification. This adds no shipping route or acceptance credit.
