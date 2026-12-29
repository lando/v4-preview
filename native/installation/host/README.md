# Missing installation roots under borrowed parents

This Linux experiment connects real directory metadata and a closed startup
environment to `installation.project`. No shipping route, workspace membership
or package grants change. It only handles the case where **all four root
entries are absent**. It never opens a settings file, follows a leaf, lists a
directory or chooses a filesystem lookup from process input.

## Minimum host prerequisite

A trusted launcher must authorize four exact (parent handle, child name)
bindings for data, configuration, cache and plugins, including disclosure of
their canonical names and the derived config.yml path. It must independently
establish trusted ancestry, local filesystem eligibility, mount identity and
namespace stability, and keep descriptors, policy and environment immutable
through output. The CLI currently has no such loan. Root variable values, an
owned directory, cwd, path spelling and the mere existence of a descriptor do
not confer this authority. The test generates a temporary binding table from
its own disposable parents before assigning process root variables. Never
compile real installation paths into a product or trust arbitrary inherited
descriptor numbers.

The C boundary in absent.c exercises explicit filesystem metadata authority.
Blood's test adapter grants Env and Stdio and calls the Capture FFI. Those
manifest capabilities do not sandbox C. The shipping pure installation package
still has no capabilities. The probe uses the existing CLI name-only collector
before reading any values. It requires all four root variables, explicit
telemetry opt-out (0 or false), and at most one canonical HTTP or HTTPS router
port. HOME, LANG, TMPDIR, PATH and NO_COLOR may be named but their values
are ignored by the adapter. Duplicate, unknown or malformed names refuse.
No helper, registry, app, default home or project configuration is resolved.

## Evidence and limits

* All four claims must match the independent approved names before lookup.
  Distinct slots identify different (device, inode, leaf) tuples within one
  host loan. The compiled fixture reuses one label across processes. Neither
  it nor a slot number is a durable or transferable identity. A real launcher
  must issue fresh request-scoped bindings. Matching strings alone cannot
  produce a result.
* Each parent must match its borrowed directory, device, inode and absolute
  no-symlink openat2 lookup. The effective user must own the parent and group
  and other write bits must be clear. The only accepted leaf result is ENOENT
  from a single-component no-follow fstatat on that parent. A present entry
  of any kind, even an empty directory or dangling link, yields unknown.
  Missing syscall support, incomplete bindings and uncertain metadata also
  yield unknown. No second lookup method is attempted.
* Only this confirmed absent profile supplies FileState.Absent. The public
  root, raw and effective projections use the existing precedence rules.
  Validation can only emit the two attributed internal listener conflicts.
  Other requests and unsupported projections are silent in this probe.
* The adapter holds the provisional result until a second full check of
  bindings, absence, parent identities and ctime/mtime. This detects ordinary
  replacement during observation. It cannot rule out all concurrent writers,
  timestamp reuse, mount aliases or changes after the last check. The loan
  must cover those risks independently.

## Reproduce

From native, run `python3 -B installation/host/check.py SOURCE REFERENCE` with
the same pinned checkout, compiled reference, Blood and Bun as the parent
installation tests. Linux openat2 and a C11 compiler are required for the
positive controls. Two unrelated synthetic layouts exercise identical argv,
environment, cwd and executable location, with approved handles passed only
to the probe. The harness checks both streams, status and fixture snapshots.
The overlap peer deliberately changes disposable entries between checks.
These results do not count toward shipping CLI or unified guide parity.
