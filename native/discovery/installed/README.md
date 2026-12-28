# Synthetic installed metadata

Run `python3 -B installed/check.py /absolute/path/to/compiled/lando` from
native/discovery with the 48d4e9187 reference, Blood 0.0.26 and the pinned YAML
dependency cached. The test compiles a disposable entry and invokes each
binary with explicit synthetic settings. It compares both streams, exit
status and filesystem snapshots. These independent cases are separate from
the public acceptance cases.

Run `python3 -B installed/acceptance.py /absolute/path/to/compiled/lando /path/to/source`
against the harness at 2f8a060845607d0e15c5ecddd884a0dff81c5be4. The last
argument defaults to this checkout after the harness lands. The driver uses
the unmodified next_cases, execute and compare functions. Each invocation
writes the synthetic SDK input outside the measured fixture, then runs
the native reader against that input. No cache or package is written by
the reader. The launcher makes timing results unsuitable for benchmarking.

All five completion steps matched. Three completion-only cases passed.
The 12 help cases and mixed unregister case still mismatch because the
completion entry refuses all 14 help requests. The two unregister completion
steps are checked individually, including the disappearance of fx:dump.

Only `workspace.sh installed` stages metadata.blood. Both ordinary discovery
and the read-only entry supply no installed overlay. The isolated entry
calls `complete_with_metadata(args, version, paths, snapshot)`. The snapshot
is private to the adapter and scoped to the fixture home, application and
version. The Python runner reads only registry and package paths it created.
It transfers raw manifest objects grouped by tier. Blood resolves owner
replacement, conflicts, aliases and visibility. The app identity comes from
the same discovery pass as the index lookup. A stale app index loses app
commands and policy independently of the installed projection.

This prototype supports string aliases, boolean topLevelAlias and cold
commands without stored inputs. It does not support overriding a bundled
owner, deprecated notices, full help topics, arbitrary package layouts,
live filesystem observation or implementation identity. The fixture's
disabled list is supplied directly. A snapshot supplied by a real registry
would require the checks in SOURCE.md. Do not ship this fixture, derive
authority from it or connect the default CLI.
