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

* Supply a complete Vec of InstalledSource observations with unique scope
  (system, user, app), absolute plugins root, raw registry JSON and packages.
  Each InstalledPackage has an independently observed absolute directory
  path and raw package.json body. Omit app for global selection. Exclude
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
