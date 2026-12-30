# Selected-provider read seam

`doctorread.project` applies `selection.resolve`, requires an independently
supplied registry observation for that exact selected ID, and projects one
`provider/selected-provider` check. `Registry.Absent` requires a complete check of the enabled inventory
that confirms the selected ID is absent. Use `Registry.Unknown` when inventory
is unchecked or incomplete. Confirmed absence is a finding. Unknown, failed
or mismatched registry observations refuse. A selected managed Lando
runtime can project idle only when the caller supplies explicit idle evidence.
The package does not enumerate providers or collect registry evidence.

`doctorread.read` uses the same admission check. Only an explicitly selected
Docker provider with a caller-supplied Docker `provider.Engine` reaches the
existing bounded Unix GET `provider.info`. It makes one logical observation,
with the existing Docker API negotiation when applicable. The caller must own
how the engine and transport were admitted and tied to the selected provider.
The ID and backend checks cannot distinguish two Docker endpoints or detect a
stale invocation. This package has no host invocation route, default socket
lookup, fallback, capability grant, mutating API, or engine custody inference.

Read timeout is a transport failure. A separately observed section timeout
can be projected with `project`; that projection performs no I/O and sets
`requiresTimeoutSelfCheck` for the report aggregator. No outer timer runs here. Cancellation,
an invalid cancellation channel, and invalid requests return typed refusals.
Those outcomes carry no report or remediation. The failure descriptions use
fixed strings from the provider probe and preserve only a numeric HTTP status.
Selection provenance is a source tag and excludes the raw provider ID and
losing selection values.

Successful Docker info with an object body establishes only the status probe's
`ready` observation. Existing `provider.info` treats an empty Docker response
as an empty object. Invalid JSON or nonobjects are invalid info. Requiring objects is narrower
than the upstream status mapping of any successful info result. The optional
legacy fingerprint is derived from the same decoded object and suppressed for
missing, unusable, or duplicate identity inputs. The default Blood 0.0.26
decoder retains duplicates; a caller of the pure seam that collapses keys must
handle that ambiguity before projection. No raw identity, payload or
endpoint appears in the report. A fingerprint supplies no evidence of storage
continuity or ownership.

`findingSummary` and `findingCompletion` count one finding only. `complete` implements the TypeScript
completion rule for a supplied summary. When `requiresTimeoutSelfCheck` is true, the full doctor aggregator must add a
`doctor-self` finding for the isolated provider-status timeout. The full command
may also consult providers, versions, capabilities, plugin checks, setup readiness,
and other sections. The package
does not render or dispatch doctor and provides no full-command acceptance.

The reference contracts are `core/src/cli/commands/doctor-provider.ts`,
`core/src/cli/commands/doctor-report-model.ts`, and
`core/src/cli/commands/doctor.ts`. Docker maps successful info to `ready` in
`plugins/provider-docker/src/index.ts`. Package tests use pure synthetic values.

For a host-owned diagnostic invocation, call:

```blood
doctorread.read_with_budget(input, registry, platform, engine, remaining_ms)
```

The arguments are the same as for `read`, followed by the whole milliseconds
remaining on the host's monotonic invocation clock. Pass a fresh sample
immediately before the call. The selected Docker `provider.Engine` must carry
the invocation's admitted absolute Unix socket and optional owned cancellation
pipe read descriptor. The host remains responsible for selection, endpoint
admission, descriptor lifetime, and revalidating its deadline before publishing
the complete report. Confirmed provider absence takes no transport budget.

The limit accepts 0–5,000 ms. A zero budget checks cancellation and then
expires without connecting. Larger limits are refused. The transport captures
one monotonic deadline before allocating response buffers and shares it across
`/v1.43/info` and the optional `/v1.44/info` retry. The body limit stays at 4 MiB
and both version headers remain bounded. A checkpoint after decoding discards
results that missed the deadline or became cancelled. Expiry yields the
existing section-timeout finding with `requiresTimeoutSelfCheck`. Cancellation
returns `.Cancelled` without a report. Other failures retain the existing
typed and redacted diagnostic mapping. The lower-level
`provider.docker_info_with_budget(engine, remaining_ms)` returns
`provider.Failure.DeadlineExceeded` on expiry. It returns decoded info for
internal use, so use the doctorread projection for public output.

The standalone `read` continues to use its five-second per-attempt timeout.
The bounded adapter is implemented for the Unix libcurl transport. The
synthetic Windows adapter refuses this interface.
