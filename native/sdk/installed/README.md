# Installed metadata proof

Run from native/sdk with Blood 0.0.26 and a trusted pinned reference built as
described for compare_metadata.py. Only use disposable synthetic inputs.

```sh
bash check.sh
python3 -B installed/check.py /path/to/48d4e9187/source /path/to/compiled/lando
```

The second command verifies the reference receipt and bundled inputs, builds
a disposable release probe and compares against the compiled Linux x64 CLI.
The probe consumes argv and at most 1 MiB of JSON on stdin. Its test-only
plain help page uses the pinned build title and native/catalog.json rows.
No plugin entry file is created or imported. The SDK has no host services.

## Discovery owner handoff

Call `sdk.discover_installed(1, sources, occupied, disabled)` on every fresh
observation. It returns `sdk.Installed` or fails with `sdk.DiscoveryError`.

* Supply exactly three InstalledSource observations with unique scopes
  (system, user, app), absolute plugins root, raw registry JSON and packages.
  Each InstalledPackage has an independently observed absolute directory
  path and raw package.json body. This API requires an app context. Global
  selection is unsupported. Never manufacture an empty app layer. Exclude
  disabled package bytes when possible. The host must independently verify
  root provenance and path containment, including symlinks, and obtain a
  coherent snapshot. Never use registry strings to authorize file reads.
  Missing evidence must fail, distinct from a verified empty registry.
* Supply all occupied core/tooling IDs and spellings, including aliases,
  plus disabled external package names. The SDK reserves compiled command
  IDs, refuses bundled substitutions or bundled disable policy and processes
  system, user, app in order. Later packages replace by name in the original
  position. The first remaining owner wins each ID.
* Merge commands before help and completion ownership resolution. Map id to
  canonicalId and typeable, preserve summary, plugin, provenance and version.
  Use source plugin, implementation discovered, no extras and unknown inputs.
  Do not route invocation, targeted help or cache refresh to an implementation.
  The snapshot digest binds ordered observations, protected IDs and disables.
  manifest_digest hashes the literal package.json bytes. Neither digest
  authenticates an owner, executable or trust decision. No cache is persisted.

## Coverage

Pinned acceptance source `native/acceptance/next_cases.py` at
`2f8a060845607d0e15c5ecddd884a0dff81c5be4`, SHA-256
`5efc0257c83fb12e3a81a1f0d6580cb323267f5a79258b9f569a5c3e884b5265`.
The fixture mirrors its registry and package JSON and omits index.ts.
Seven of sixteen installed cases exercise metadata alone in this adapter.
They cover three list and three completion cases and the four-step unregister
workflow with package files retained. Nine direct, alias and JSON help cases
need a loaded descriptor and are refused. This is a standalone comparison.
It does not change the production CLI or establish an integrated gate pass.

Additional comparisons cover empty registries, same-length edits, layered
fallback, reverse declaration order and the installed rows projected from
the reference help JSON. Full JSON envelopes are outside this test.

The closed subset requires scoped lowercase names, numeric three-part
versions, exact API 4 envelopes with index.ts and 1–16 canonical namespaced
commands with printable ASCII summaries. At most 32 registrations per scope,
32 KiB per registry, 16 KiB per package and 256 KiB of aggregate document
bytes. Ambiguous, malformed or unsupported evidence refuses the snapshot.
The reference can skip individual bad records. Rich descriptors, aliases,
hidden/deprecated claims, runtime inputs, localized ordering, terminal help,
non-Bash protocols and non-Linux platforms remain unqualified.

## Single-request SDK to discovery bridge

The separate bridge exercises the discovery owner's pure command and cursor
functions. The narrow display adapter above continues to refuse hidden and
aliased output. Both use the same selection code. This fixture has one
synthetic app, default alias policy, no disabled names and no cached inputs.
It does not establish production source completeness.

1. Stage `native/discovery` from public `8b77c316cd12a02a2ad35181e7e8dacb97ea6ed5`
   in a disposable directory. Apply only the commands.blood and cursor.blood
   hunks of the discovery owner's `8ec033f2..1ff622ff` review diff. The resulting
   Git blobs are `94451651e93b48a0d9360acd55017d6a2932780d` and
   `a2a1b8afb7592276c7d9aff1d956509cce3b96d5`. These changes are a separate
   unpublished dependency. The current SDK checkout alone lacks those functions.
2. From native/sdk run the following with that local diff, the pinned reference
   source and its compiled binary. The harness checks all five discovery inputs
   by SHA-256 before compiling. It stages only the types and pure helpers from
   index.blood and main.blood. No filesystem capability is granted.

```sh
stage=$(mktemp -d)
git -C ../.. archive 8b77c316cd12a02a2ad35181e7e8dacb97ea6ed5 native/discovery | tar -x -C "$stage"
git -C "$stage" apply --include=native/discovery/commands.blood --include=native/discovery/cursor.blood "$absolute_review_diff"
python3 -B installed/bridge.py "$stage/native/discovery" "$reference_source" "$reference_binary"
```

### Exact conversion

The fixture host fixes its root independently at build time. The driver
creates all three registries at known paths and provides their exact bytes.
Every request must match all three expected roots. Missing observations,
wrong roots, duplicate scopes, invalid declarations and more than 512 selected
commands refuse the request. A checked empty registry is explicit. The driver
never follows a path supplied in registry JSON. A production host must
separately establish canonical roots, absence, current version, policy and
coherent file identity. The SDK cannot verify those from a data document.

* Call `sdk.discover_for_completion(1, sources, occupied, disabled)`. Keep the
  resulting `sdk.Installed` for this invocation only. Preserve owner, source
  tier, version and manifest digest on each SDK row. These fields identify
  observations and confer no implementation identity or trust.
* Convert with `entries_for(snapshot)` in the discovery namespace. One
  `discovery.Command` per selected row uses the same id and summary, source
  `plugin`, accepted spellings `[id, ...aliases]` and names equal to accepted
  unless hidden, when names is empty. Boolean topLevelAlias drops the first
  namespace and precedes up to 32 ordered, deduplicated string aliases.
  Deprecation objects and custom topLevelAlias spellings are unsupported.
* No loaded inputs exist. Encode a Target with services false, more true and
  all global flags owned except --format, --json, -j, --jq, --help and -h.
  Discovery resolves final ownership and visibility in `command_catalog`,
  then `complete_catalog` and `encode` produce the protocol reply. No custom
  inputs, service suggestions, executable route or targeted help are inferred.
* For the owner's future `complete_with_metadata` adapter, construct
  `InstalledSnapshot { version, home, app, entries: entries_for(snapshot) }`
  inside discovery from the same verified request context. Discard after use.
  This proof tests the pure functions beneath that API. Its filesystem router,
  cache and host verification remain separate integration steps.

The 41 exact Linux x64 Bash comparisons cover scope changes, removal,
unknown inputs, aliases, reserved spellings, competing owners and hidden
commands. Nine candidate refusals cover direct, alias and JSON help,
invocation and invalid observations. Direct help needs a loaded descriptor.
Only completion queries run against the compiled reference in this bridge.

## Document rejection tests

Both release probes run `installed/documents.py` on the compiled completion
entry point. For every key in the registry, Registration, Envelope, Descriptor,
contributions and command objects, the generator duplicates the member with
an equal and a conflicting value. It tries literal keys and a Unicode escape
in either occurrence. The same matrix covers the outer observation document.

Each probe must reject 108 registry/package duplicates, 90 observation
duplicates, 34 malformed inputs and 14 incomplete observations with exit 1
and empty stdout and stderr. Six controls exercise valid inputs, including
escaped keys, reordered scopes and trailing JSON whitespace. All seven proper
subsets of system, user and app are incomplete. A verified empty registry is
still a valid observation. Disabled owners contribute no package metadata.

Blood 0.0.26 typed decoding rejects these nested duplicates. Rerun the matrix
when updating the compiler or changing schemas. These checks establish
behavior for the tested documents only. They provide no proof of file origin.

## Versioned npm observations

The original discovery functions retain the flattened fixture format.
The separate `discover_npm_for_completion` function uses the same command
selection with versioned npm observations. Each registry row requires
`name`, `version`, `path`, `requestedSelector` and `source: "installed"`.
For a root of `/fixture/app/plugins`, a supported entry looks like this.

```json
{
  "@example/fx": {
    "name": "@example/fx",
    "version": "1.0.0",
    "path": "/fixture/app/plugins/@example/fx/1.0.0",
    "requestedSelector": "latest",
    "source": "installed"
  }
}
```

The supported selector is `latest` or the exact canonical numeric version.
The SDK rejects duplicate fields and entries, bundled substitutions and
other source shapes. For this profile, the existing narrow manifest
envelope accepts `index.js` as well as `index.ts` solely as metadata.

Discovery can call `npm_packages(root, registry, disabled)` before acquiring
package bodies. It returns active scope, package and version components
in registry order. Construct the directory relative to an independently
authorized root handle from those components. The serialized registry path
is checked for equality and is never used to open a file. Preserve original
registry bytes and pass only the selected active package observations to
the second function. Retain all three observed scopes and keep unknown
observations outside this interface.

Both stages limit each registry to 32 KiB and 32 entries, each path to
640 bytes, and disabled names to 128 entries of at most 96 bytes each.
The second stage also limits each package to 16 KiB and the observation
to 256 KiB. Enforce the package and aggregate observation limits while
reading, before returning acquired bytes to the SDK. The SDK binds the
npm observation in a separate digest domain.
Directory custody, freshness and spelling policy belong to the caller.
This profile supports inert metadata for a bounded subset of npm installs.


Run `python3 -B installed/check_npm.py /path/to/pinned/reference/source`
from `native/sdk` with Bun and Blood 0.0.26 on PATH. The harness calls the
pinned TypeScript registry planner with a supplied synthetic path and checks
the serialized rows for both supported selectors in a disposable Blood
workspace. It checks the writer projection and SDK decoding. Plugin installation
and activation are outside the harness.
