# Synthetic executable plan trial

`apptrial.lowerSynthetic(document, requested)` accepts the SDK-encoded
`CurrentExecutableAppPlan` for one fixed Docker fixture. The document must be
at most 65,536 bytes. The entire app must match, including unselected services,
image process users, resolved metadata and empty policy fields. Duplicate keys,
unknown fields, expressions, credentials, helpers, mounts and host policy are
refused. The typed failure is `Refusal`. No partial steps are returned.

The opaque `Lowered` retains the validated inputs. `state.evidence()` returns
a detached copy. Its requests describe the prepared create stage only. The
v5 fingerprint covers both logical networks even though the request initially
attaches just the app network. The serializer assumes this fixture's canonical
key order and empty options. Expanding admission requires new canonicalization
and request comparisons.

| Requested | Ordered service gates |
| --- | --- |
| `["web"]` | `db` Completed, `web` Running |
| `["db"]` | `db` Running |

For the provider owner's disposable `job` fixture, use the first row. Map
`id` and `root` to `disposable.App`. Each step's `service` supplies
`disposable.Service.name`, with the same fingerprint and gate. Project required
dependency service names in order. Keep the full conditions, artifact, container
name (`step.name`) and request alongside this mapping. Evidence is mutable
and carries no authority. No provider or executor is linked. A request or
fingerprint alone cannot establish ownership, readiness or permission.

Run `./test.sh` with Blood 0.0.26 and the repository's Bun dependencies.
The scratch workspace strips the app CLI and stages both libraries without
capabilities. Only the test caller uses standard I/O. The compiled oracle
encodes the SDK fixture, selects with the engine, derives completion intent
and calls the pure container-runtime lowering and request builder. It compares
decoded JSON in both declaration orders and checks redacted refusals.
