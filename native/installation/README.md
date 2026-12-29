# Installation observations

Standalone Blood 0.0.26 package with `caps: []`. It has no shipping workspace
membership, CLI route or host adapter. The CLI still refuses installation reads
and validation. Public schema descriptions remain independent.

## API

A trusted caller constructs one `installation.Observation` from three pieces
of evidence captured for the same request. There is no wire decoder.

* `ApprovedRoots` covers four explicit root overrides. Each `PublicRoot`
  carries a nonzero host-issued identity and an approved public display path.
  The snapshot label is also nonzero. The resolver rejects repeated identities,
  overlapping roots, ambiguous paths and sensitive-looking components. Paths
  are bounded ASCII absolute paths with no fixed location or naming convention.
* `SettingsEvidence` binds the snapshot and configuration root identity to
  `Absent`, `EmptyMapping`, `Validated`, `Unknown` or `Unsupported`.
  A validated file must consist entirely of one or more typed public leaves
  from `telemetry.enabled`, `landofileLoad.allowOutsideRoot`, `router.httpPort`
  and `router.httpsPort`. The host must never construct this
  evidence from an incomplete document or by dropping fields.
* `override_snapshot` binds the complete override observation. `CompleteOptOut`
  attests to the four explicit root variables, an explicit telemetry opt-out
  and zero or one canonical router port override. No other effective overrides
  or configuration sources may be present. Missing or incoherent evidence is
  unknown. Known unsupported input refuses.

`resolve` checks the file ports even when overridden. Effective port and
policy fields retain their source. The explicit telemetry opt-out wins over
the file. Unset listener ports default to 80 and 443 for collision checks
and stay omitted from the config view. The SDK's fixed listener errors take
precedence over equal ports. Other equal pairs refuse.

`project(observation, request)` rechecks the evidence. `Config` and `Get`
produce public JSON values. `EmptyRaw` requires confirmed absence or a
validated empty mapping. `Validate` can only report the attributed environment
errors for HTTPS on 80 or HTTP on 443. No validation success is possible.
A caller must suppress both `Unknown` and `Unsupported`. The test adapter
uses UI redaction and the standard meta:config envelope.

## Missing host boundary

These labels are caller assertions, with no power to establish trust.
Never populate them from command arguments, project files, plugins or
self-reported environment flags in a production adapter. An authorized host
must independently establish each root's ownership and authority to disclose
its path, including the derived config.yml path. It must bind stable identities
to the same observation using trusted directory handles, no-follow traversal
and revalidation against replacement. Missing leaves require a verified parent
and an authoritative absence result. Permission failures, dangling symlinks,
races and missing parents cannot stand in for verified absence.

The host must attest to the complete settings document and override inventory
under bounded parsing and independent validation, reject duplicate names,
ambiguous provenance and unsupported layers, and check the resulting public
paths against the invocation's disclosure policy. Neither lexical checks nor
directory emptiness supply this authority. No such host is implemented here.

## Test-only comparison

From native, run `bash installation/test.sh SOURCE REFERENCE` with the clean
pinned checkout, compiled reference and Blood 0.0.26 on PATH. The probe
receives synthetic public paths and closed fixture tags through argv. It runs
with an empty environment and cannot discover or read files. Only the probe
uses the UI and argument/output capabilities. The Python harness owns the
fixtures and runs both binaries at the same installation path. It compares
status, exact streams and filesystem snapshots. It reads the pinned guide AST
through test-config-description.py. Two layouts exercise the same four guide
scenarios. These are probe comparisons only and add no shipping parity credit.
