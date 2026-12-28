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
