# Static refresh comparison

From native/discovery run `python3 -B workflow/check.py /absolute/path/to/compiled/lando`
with the 48d4e9187 reference, the Blood 0.0.26 YAML cache populated, and a
Linux C compiler. This creates a private disposable workspace. The separate
driver embeds only that fixture's absolute roots and synthetic environment
names. Its launcher constructs that exact environment. It excludes the
unsupported shell profile and telemetry overrides. The reference retains
the acceptance runner's telemetry opt-out. No host enumeration, real user
cache, default CLI routing, provider, task execution or cache authorization
is involved. Do not ship the generated driver.

The pure projection follows core/src/cli/commands/app-cache-refresh.ts for
ready tasks and literal node:22 and postgres services, sorted by name.
The default postgres artifact and psql summary follow
plugins/service-lando/src/services/postgres.ts. No connection or credentials
are constructed. This subset lacks planner warnings, unavailable task
diagnostics, redaction, plugin registration, other service artifacts and
other renderers. The driver only supports the tested JSON invocation and
completion protocol. Projection failure precedes publication.

The seven cache cases use the acceptance runner's real edits, corruption,
index controls and byte comparison. All seven remain raw mismatches because
the eight successful refreshes report the actual native commands.v1.json
path instead of commands.bin. The secondary check permits only that exact
filename substitution. It checks no legacy file exists. This is isolated
adapter evidence and earns no integrated CLI credit.

## Windows design boundary

The portable C test models a borrowed immutable pointer table of UTF-16
entries. It reads only key units through the first equals sign. It refuses
drive pseudo-entries, malformed keys, non-ASCII and overflow. The consuming
host must reject duplicate canonical names. Neither the Windows API nor CRT
is called. GetEnvironmentStringsW would materialize the full environment,
including values. A CRT table might be lazily created or stale. There is
no proven complete value-free source here. Windows observation therefore
remains unsupported. This synthetic test does not establish Windows ABI,
case-folding or runtime compatibility.

## Private generation experiment

Run `python3 -B workflow/compare.py /absolute/path/to/reference/lando /absolute/path/to/shipping/lando`
with the 48d4e9187 reference and a release build stamped 4.0.0-dev+48d4e9187.
The runner uses the unmodified seven cache cases, execute and compare
functions. It runs the shipping CLI and a separately compiled fixture
against identical reference steps, with no path or output substitutions.
Only the fixture uses the synthetic installation launcher described above.
The older JSON-only check remains available unchanged.

In a fresh private tree an explicit JSON refresh publishes both native JSON
views. It commits the named app index last at the reported commands.bin path
with mode 0600. The frame consists of LDIX, NUL, v1, NUL, 64 lower-case
hex SHA-256 characters, NUL and the exact canonical native record. A reader
requires all three copies to agree with the current validated observation.
Missing, mixed, stale or damaged generations lose app contributions, including
alias policy. Completion uses the fresh-only reader and never writes or
repairs the cache. Explicit refresh may replace stale matching native records
but refuses occupied foreign, malformed and linked destinations. A checksum
does not confer authority. The fixture never executes or authorizes tooling.

This is a private format experiment. It cannot share a directory with a
legacy LCAC writer or reader. No shipped code reads or writes this frame.
The three individual durable replacements are not a transaction. The test
assumes stationary private directories and a single writer. It does not
demonstrate hostile concurrent path protection, recovery after I/O failure,
or complete production policy and installation observation. Those gaps
and the shared legacy filename preclude routing this through the CLI.
Report fixture and shipping counts separately. No integrated credit follows
from passing a fixture case.

The reference needs its adjacent lando.source-digest receipt. The runner
checks mode 0600 on publication and uses a private umask for damage tests.
It does not verify file ownership or access mode on every cold read.
