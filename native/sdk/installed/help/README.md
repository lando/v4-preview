# Resolved command help, inert comparison

The compiled CLI's installed path calls `catalog.resolve`, which calls
`loadPluginSpec` before `tryPluginCommandHelp` can render. It can also record
loaded inputs. A manifest summary and a digest cannot establish that result.
The shipping CLI and discovery bridge still refuse targeted installed help.

The SDK's private `HelpSpecV1` projection describes a canonical command with
its owner, package version, source tier, manifest digest, summary, policy,
streaming mode, ordered fields and typed defaults. The host must supply the
complete reviewed record. It must never infer an empty input schema from
unknown inputs. The projection preserves declaration order in JSON and sorts
text flags for the existing plain renderer. It supports Linux x64, English
plain output, canonical spellings and the pinned flag conventions only.

## Boundary

Only the standalone test host stages `descriptor.blood.in` and generated
pins. It has argv and stdio. It accepts no descriptor or implementation from
stdin. The test builder binds a reviewed descriptor to a command ID and the
SHA-256 of an exact synthetic observation document. The host also rechecks
all three layers with `discover_installed`, verifies a single selected owner
and cross-checks version, provenance, summary and package manifest digest.
Empty stdin selects only pinned compiled IDs. Fixture digests are test data.
They cannot prove filesystem freshness, consent or implementation identity.

Only a separate future host design could establish those facts, including
effective alias and disable policy, application identity and reliable
redaction. This projection uses fixed public summaries and descriptions.
It must not be exposed to arbitrary plugin text or trusted as a loader.
There is no installed descriptor file convention, JavaScript evaluation,
plugin import or registration change here.

## Reproduce

With the SDK toolchain on PATH, use the clean, bootstrapped reference source
at `48d4e918701ed311fcef13826167c09619fdc4f2`, its compiled Lando receipt,
and Linux x64 Bun 1.5.0 for reference tests only. Run from native/sdk.

```sh
bash check.sh
python3 -B installed/help/check.py "$lab/source" "$lab/reference/lando" "$lab/package/bin/bun"
```

The Python driver checks the source revision and clean status, Bun hash,
compiled reference receipt and bundled input pin. The reference renderer
compiles with installation disabled. It exercises the actual TypeScript
`tryPluginCommandHelp` with an inert, already resolved catalog row.
No command body, graph, module path or loader is supplied. No tests run
against user registries. Synthetic records cover an empty input schema and
one with two flags and a required argument at each scope.

* The unmodified selected acceptance gate runs 15 bundled canonical help
  commands against the compiled reference and the standalone probe. The
  remaining 1,077 cases are unselected. A selected pass leaves release blocked.
* Direct bundled comparisons check 30 exact text replies and 30 JSON
  projections. The inert renderer checks 12 exact text replies and 12
  JSON projections. The nine installed help controls from next_cases.py
  also apply to the simple renderer sample. They are response checks only.
* The reference renderer labels its resolved input `validated`. The native
  projection always labels its inert input `discovered`. Both labels are
  asserted independently. Every other output byte, exit status and stderr
  must match. There is no exact installed JSON or live routing claim.
* The 28 negative cases include six requests that match the compiled digest
  but have an intentionally inconsistent host record. Unsupported operations,
  changed inputs and conflicts refuse with exit 2 and no output.

The standard installed-help suite imports its synthetic entry module in the
reference. It is excluded here. For a production gate the nine installed
cases remain unsupported until an independently approved host and descriptor
validation contract exists.

## Typed observation playback

The comparison driver also builds a separate argv-only playback probe.
Python reads three disposable, stationary registry layers and the known
`@example-fx/package.json` file at test setup. It never follows registry paths.
The test embeds those samples at compile time. The probe takes a sample name
and help arguments, with no filesystem access or stdin reader. There is no
entry module. For an already compiled local renderer from the same source,
run `python3 -B installed/help/playback.py /path/to/oracle` from native/sdk.

The fixture seam is `sdk.observed_help(args, sources: Vec<sdk.InstalledSource>)`.
It bounds the three layers and uses Blood 0.0.26 JSON encoding in declaration
order to reuse the reviewed observation check. The pins come from fixture
construction before capture. They include the absolute synthetic roots,
ordered layers and raw registry and manifest bytes. The empty field schema,
owner, version and manifest SHA-256 are constants independent of capture.
The 16 refusals include five matching observation pins with deliberately
inconsistent descriptors. Six text responses match the compiled renderer
exactly. Three JSON projections preserve the status distinction above.

A discovery fixture owner could pass the original typed sources after
checking the stationary root and current app. A command list alone omits
the raw observations needed for binding. Different source ordering, empty
layer representation or registry bytes require explicit fixture review.
This test does not exercise the native disk reader, concurrent changes,
production routing or a loaded plugin.
