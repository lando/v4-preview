# Synthetic retained-container restart

The Blood 0.0.26 function `relaunch.project(Scenario)` returns a stop report,
ordered start steps, confirmed start receipts, any pending service, an optional
completion code and the terminal outcome. It requires no capabilities. All inputs
are supplied together. No API connection, command, timer or rollback runs.

## Supported transition

1. Supply one already selected db service or db then web with a single dependency
   on db. Use matching recorded and desired dependency order. The only conditions
   are started and completed successfully. Supply one synthetic receipt per node
   in that order. Shape errors precede all projection.
2. `serviceinfo.projectStops` produces the full serial stop trace. With two nodes
   it stops web before db. Each retained service has a before inspection, stop
   attempt and after inspection. Acknowledgement can release a stop dependency
   even without exit evidence. Stop failure, interruption or refusal ends the
   restart projection with the original partial trace.
3. The local transition to start requires observed exit for every retained ID.
   Absence or unknown exit cannot cross this boundary. Both readings must match
   the independently expected identity and prior run marker. Require running
   before and exited after. Refuse parked markers, contradictory flags, changed
   same-run restart counts and malformed counters. This is stricter than info.
4. The pair scheduler records reached steps. StartDb and VerifyDb precede
   any completion check. StartWeb and VerifyWeb require dependency admission.
   Acknowledgement alone leaves a pending service until matching running evidence
   for the distinct new marker. An unanswered start or failed verification leaves
   that service unconfirmed. Interruption during a gate leaves no pending start.
5. Completed edges use a separate exited reading for the new db run and an exit
   code in 0–255. A known nonzero code blocks a required edge. An optional edge
   can proceed on that known failure. Missing evidence halts either case.
   An unreached interruption has no effect. ScheduleSettled describes the
   callback schedule only. Confirmed is historical and does not imply readiness.

Markers are private opaque synthetic State.StartedAt values. Equality and change
check consistency only. The caller supplies their provenance and order. These
checks cannot establish freshness, custody, permission or a real process lifetime.

## Reference and limits

Run `blood --frozen test --release` and `bash graph/reference.sh` in native/provider.
The reference source is lando/v4-preview at
`6528a234c75209bc1e3a48e8d9abcd918a43e526`. The compiled comparator reuses
serviceinfo/stops.mjs for the in-memory stopContainer and runServiceStopSchedule
trace. It compares reached start callbacks with runServiceStartSchedule from
container-runtime/src/service-start-schedule.ts. Start and verification steps
are injected callbacks, with no claim about provider HTTP start traffic.
The transition barrier, marker rules and partial reports are local controls.

The full engine/src/operations/restart.ts path needs app activation, records and
events. app-relaunch.ts reacquires provider state and coordinates images, sync,
volumes and drain. selected-relaunch.ts requires an applied plan and additional
routing and admission checks. None of these functions runs here. No selected or
whole-app CLI parity, health gate, resource replacement, concurrent execution,
shipping dispatch or live acceptance follows from these synthetic comparisons.
