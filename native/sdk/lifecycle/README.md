# Command session V1

The host owns a linear session for each sequential command stream. Registration
selects only declarations already compiled into the SDK. The shipping
allowlist is empty. An installed manifest, discovered page, invocation or
owner string cannot add commands. The two existing declaration shapes
are a literal reply and a reply with one ASCII name. Both execute the
same pure Blood implementation as `sdk.invoke`.

## Host use

1. Call `register_commands(1, enabled, occupied)`. The host supplies enabled
   package names and reserved command spellings. The existing atomic
   registration checks also protect bundled command IDs. Each binding
   retains its owner. Rebuild the session after a policy change.
2. Call `begin_command(mut session, call, notices)` with the admitted owner,
   canonical ID, a positive increasing u64 invocation number and either
   `.None` or `.Name(value)`. Pass at most eight ordered notices. The host
   chooses closed notice codes and cannot supply arbitrary warning text.
   A mismatch, busy session, invalid sequence or name above 32 bytes
   refuses admission without an event or a change to the sequence.
3. Publish the returned init projection if desired. Check cancellation.
   Call `finish_command(mut session, invocation, decision)` with `.Run` or
   `.Cancel(reason)`. Only the current invocation can finish. Cancellation
   skips the handler. A bounded but empty or nonalphabetic name fails
   validation during a run. Begin and finish borrow the session exclusively.
   A failed borrow operation leaves the owner and pending call intact.
4. Read `command_verdict`, `command_exit`, `terminal_event` and
   `command_envelope` from the opaque completion. These projections do
   not rerun the handler. The host publishes events and writes any output.
   The SDK neither receives OS signals nor owns process exit or streams.
5. Call `close_commands(move session)`. This replaces the old mutable
   close API. Idle close consumes the session and returns `.None`.
   Busy close returns `.Some(active)` with the same pending call. The
   caller must handle this linear option and use the returned owner
   for any subsequent finish or close.
6. To abandon work on an error path, call `cancel_and_close(move session)`.
   This always consumes ownership. An idle session yields `.None`. A
   pending call yields its cancelled completion with the original invocation
   ID and warnings, without running the handler. The probe deliberately
   discards this completion if init delivery itself fails.

Blood 0.0.26 enforces consumption of this linear type on checked exits,
including early returns and failure propagation. A host that handles
errors outside a helper can lend it `mut session` and recover the owner
after the helper returns or fails. Calling `?` while owning the session
requires accounting for that owner on the error path.

The guarantee applies to a single session. Independent registrations
can use the same invocation number. Completions can be read repeatedly
or dropped. Event delivery, retries, crash recovery and cross-session
idempotency remain host responsibilities.

| Decision or outcome | Event suffix | Failure tag | Exit |
| --- | --- | --- | --- |
| Message | run | absent | 0 |
| Invalid name | error | CommandInputValidationError | 2 |
| Cancelled without a signal | error | Interrupted | 1 |
| SIGINT, SIGTERM, SIGHUP | error | Interrupted | 130, 143, 129 |

Cancellation uses `CommandInterruptedError` in the envelope. Event names
are `cli-<canonical id>-init`, `-run` and `-error`. Projections contain
the ID and session-local invocation number as a string. They omit argv,
paths, timestamps, duration and app context. Only success contains the
public reply, including the supplied non-sensitive name. Never submit
secrets. There is no general redactor. A warning is independent of the
outcome and retains its position on cancellation or failure.

## Reference and limits

* `sdk/src/plugins/module.ts` and `plugins/command.ts` define the executable
  loader map, typed inputs, run effect, result schema and completion.
  `core/src/cli/plugin-command-catalog.ts`, `event-command-target.ts` and
  `run-plugin-owned-command.ts` resolve ownership, validate the loaded
  descriptor and apply grants. This adapter accepts no loaders, handlers
  from a document, callbacks, dynamic libraries, event subscribers or
  service grants. The separate QuickJS proof is not linked.
* `core/src/cli/command-lifecycle.ts` and `sdk/src/events/cli.ts` define
  init and terminal publication. V1 returns a reduced event record.
  It does not implement the reference event service, Effect finalizers,
  parallelism, nested invocations or preemption during a synchronous run.
* `sdk/src/command-result/completion.ts` and `envelope.ts` supply semantic
  success and v4 serialization. `core/src/cli/command-interruption.ts`
  supplies signal status mapping. The test builds these local reference
  functions at 48d4e9187 with installation disabled and uses synthetic
  outcomes, errors and warnings. Invalid-name status 2 is local fixture
  policy. The comparison covers encoder bytes and interruption mappings,
  not loaded plugin dispatch or real signals.

Run from native/sdk with pinned Blood 0.0.26, the local clean bootstrapped
reference and its pinned Bun 1.5.0 compiler for the test oracle only.

```sh
bash check.sh
python3 -B lifecycle/check.py "$lab/source" "$lab/package/bin/bun"
```

The isolated probe has argv and stdio. Both SDK builds have zero
capabilities. The first uses the empty shipping allowlist. The second
uses the hash-checked test declarations and enables only greeting.
No result counts toward installed-plugin activation or shipping help.

A separate caller with no capabilities compiles and runs
`owner.blood.in` against the same fixture SDK. It proves recovery after
a failed borrowed finish, a busy close and consuming cancellation.
The driver then checks the compiler diagnostic and exact source line
for each rejected caller. These cover cloning, moving twice, reuse,
dropping, discarding a busy close result, unhandled failure propagation,
overlapping mutable borrows, consuming a mutable borrow without replacing
it and mutating a shared borrow.
