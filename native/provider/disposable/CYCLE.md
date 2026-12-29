# Incremental retained restart

The existing `trial.Peer.exchange` is synchronous for a fixed acceptance fixture.
`disposable.execute` stages an entire action and publishes on success.
`relaunch.project` compares complete synthetic histories. None lets a caller
pause after dispatch, hold an unanswered operation, and later accept or reject
one receipt. The new interface covers that boundary on the existing private
Memory only. It never accepts a transcript, handler address, path or endpoint.

## Host loop

1. Use `open` to freeze a plan. The fixture driver seeds its private Memory with
   the existing Start action before the cycle. `beginRestart(move peer, session)`
   consumes that snapshot, checks the complete session receipt and active rows,
   and reserves a new private revision. Admission consumes the supplied snapshot
   even on failure. The cycle supports a single nonempty chain up to the plan's
   64-service limit. Every service must have a running gate. Branching, missing,
   already stopped, completed and health-gated services are refused.
2. `issue(mut cycle)` returns one opaque Request. `slot` indexes the frozen
   topological plan and `operation` is one of Before, Stop, After, Start, Verify.
   There are at most five requests per slot. The host cannot change a request.
3. `dispatch(mut cycle, request)` records InFlight. From here a write is pending,
   even if its answer never arrives. Only `respond(mut cycle, request)` may
   perform the in-memory callback, once. The host may hold the returned sealed
   Delivery. Stale, duplicate, cross-cycle and out-of-order calls do not advance
   the cycle or repeat a callback.
4. `accept(mut cycle, delivery)` consumes the matching response logically. An
   acknowledged Stop remains pending until After confirms the same stopped run.
   Only after all stops, in reverse order, can Start occur in forward order.
   Start requires an unchanged retained ID and the confirmed new runs of prior
   dependencies. Verify confirms the new run is active. Counts in `progress`
   are historical confirmed prefixes. Running does not establish readiness.
5. `cancel(mut cycle)` closes further delivery and issue. `finish(move cycle)`
   consumes the linear owner, discards its private fixture and returns Progress.
   An unfinished cycle ends cancelled, preserving the pending operation, slot
   and acknowledgement bit. Refused and settled outcomes stay terminal.
   No retry, removal, rollback, cleanup operation or session export exists here.

## Review and limits

Run `blood --frozen test --release` and `bash graph/reference.sh` in native/provider.
The standalone caller in graph/joint/cycle.blood.in has only Stdio for output,
no stdin protocol, and links only the pure planner and disposable package.
The existing compiled comparator checks a required running edge against the
pinned TypeScript stop and start schedulers at commit
698086f48aa0fe2aa70124e90d43e7e1ccf8b239. It then compares the callback slots,
order and progress against that checked trace. This covers the successful
two-service overlap. Protocol refusal and cancellation tests are local controls.

Session admission establishes consistency of one in-process fixture. A caller
can copy a Memory before admission, yielding independent simulations. There is
no durable identity, external lock, recovery journal or cross-process replay
protection. A real host would need its own verified resource custody, admission,
revision fencing, transport deadlines, cancellation and uncertain-write
reconciliation. The callback is private and synchronous. There is no real
provider adapter, shipping command, dependency readiness proof or live credit.
