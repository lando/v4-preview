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

## Composed SDK and discovery fixture

Run `python3 -B installed/composed.py /path/to/reference/source` from
native/discovery on Linux with the SDK's pinned PyYAML 6.0.3, Blood 0.0.26
and cached YAML package. The reference checkout must contain the compiled
48d4e9187 core/dist/lando and its lando.source-digest receipt. The SDK
verifies both the receipt and projected command inputs.

This separate scratch build includes the full checkout's discovery, pure
config and SDK packages. Only the scratch manifest grants discovery a
dependency on sdk with zero capabilities. The test pins the SDK's
bridge.blood.in by SHA-256 and stages its selection and conversion functions
without its mock index or main. It excludes metadata.blood. Both fixtures
use the same consumer.blood and read-only protocol.

The synthetic observer supplies three explicit registry documents, including
empty scopes, and package bodies on stdin. The SDK validates the documents
and selects commands with `discover_for_completion(1, sources, occupied, [])`.
The fixed registry roots, app, build stamp and empty disabled list belong to
this fixture. Selection keeps SDK identity until projection to display
entries. Input metadata remains unknown. Invalid observations return 1
silently, non-completion requests return 2, and a different app loses the
overlay. A new registry invalidates the bundled-only static cache. The
installed projection can still answer from the independent observation.

The SDK suite compares 41 replies, checks 9 refusals and exercises 6 valid
and 246 invalid documents. Eight additional checks use nested and sibling
directories, an independently encoded disposable index and filesystem
snapshots before and after each native invocation. No default route loads
this adapter. The fixture cannot prove the completeness or freshness of a
live installation, grant trust, load plugin code or publish an index.

## Linux filesystem fixture

Run `python3 -B installed/filesystem.py /path/to/reference/source` with the
same dependencies as composed.py, a C compiler and Linux openat2 support.
The disposable build uses the same SHA-pinned SDK selector and conversion,
with a separate entry that reads no stdin or environment values. It accepts
only Bash completion in the exact synthetic app cwd. The driver has a
single fixture-specific C service for acquisition. No shipped package,
manifest, CLI route or workspace includes that service.

The harness pins the private root path and both root and app device/inode
pairs in a generated header. It creates synthetic registry and package
files in three fixed subtrees. The reader opens only registry.json and
package.json. It derives a single package directory from a validated scoped
name and requires the registry path to agree. Directory traversal, symlinks,
mount crossings beneath the root, nonregular files, multiple hard links and
foreign file owners fail closed. Each registry has three possible outcomes.

- A complete read provides the original UTF-8 bytes to the SDK.
- ENOENT for a registry means absence. After two matching scans it becomes
  an explicit empty SDK scope. Unregistered package files stay inert.
- An unknown result refuses the whole request with status 1 and no output.
  This includes an unreadable file, missing registered package, short or
  excess read, malformed or ambiguous document, and inconsistent scans.

The limits are 32 registrations per tier, 32 KiB per registry, 16 KiB per
package and 256 KiB total per scan. The SDK validates identity, versions,
visibility and precedence. A valid selection feeds the discovery catalog
and cursor with an unproven index. This fixture deliberately avoids all
cache access. The composed fixture separately tests cache and app policy.

The tests assume a stationary private filesystem during each invocation.
The two scans detect content differences but cannot guarantee an atomic
snapshot or protect against concurrent substitution between opens. No
production completeness, disabled policy, plugin execution, trust, help
rendering, nested cwd support or portability beyond Linux is established.
