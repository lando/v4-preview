# Deriving a static LCAC payload

Run `python3 -B derive/check.py /path/to/reference/checkout` from
native/discovery/codec on Linux. Use Blood 0.0.26 with the frozen config
dependency available locally and Bun 1.5.0 with preinstalled reference
dependencies. The harness checks selected TypeScript sources against
48d4e9187. Its temporary workspace gives the native driver Stdio only
and config no capabilities. The driver accepts at most 1 MiB including
JSON framing. It emits hex to stdout. Neither side refreshes an app.

The only supplied fields are file, body, version, modified and generated.
The Blood model computes the following from a single authored .lando.yml
and the existing codec's static profile.

- Source content follows engine/src/cache/command-index-source.ts with
  the canonical filename, exact bytes, empty locks and includes, and app name.
- Tooling follows engine/src/cache/command-index-derive.ts with sorted
  mappings, explicit nulls for absent options and no version constraints.
- Input revisions follow landofile/src/tooling-input-normalize.ts with
  empty flags and args and semantics version 1. The probe checks forwarding
  both enabled and disabled. The wire profile supports enabled only.
- Sorted Ready entries feed the existing entries fingerprint and JSC 14
  encoder. The verifier compares every decoded field and re-encoded byte
  against upstream, including task order and command argument variations.

The example assumes one complete static layer, no relevant environment
names, no package.json or .yarnrc.yml, no other referenced inputs and
only the modeled bundled service metadata. The driver has no way to
establish these facts. Only simple service commands, optional description
and node:22, postgres or mailpit are modeled. The oracle synthesizes npm,
npx and psql declarations for the summarized fields and calls upstream
compileToolingCommands without a plan. It does not run service plugins,
resolve launchers or establish full planner, YAML or refresh equivalence.
The source path and timestamps are synthetic. No freshness, custody,
publication or execution decision can be based on this experiment.
