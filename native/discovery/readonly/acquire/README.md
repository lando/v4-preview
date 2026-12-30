# Read-only invocation cache acquisition

The native CLI uses this Linux reader at the early completion entry.
The reader shares the names-only scanner, Config's ordinary-process check
and pinned descriptor helpers. Its explicit telemetry opt-out applies
only to this completion path. Standalone discovery, refresh and Config
retain their separate policies.

## Three inputs

1. Immutable startup environment. Collect key names in a bounded buffer and
   read only root settings and the telemetry-disabled flag by value. Treat the
   profile path as opaque. Require a typed explicit telemetry opt-out.
   Refuse unknown LANDO_ overrides. Resolve direct and nested aliases, XDG
   and home defaults. Directories are hints. The reader derives device,
   inode and effective owner from opened objects. Before startup observation
   and directory walks it requires matching nonzero real/effective UID and
   GID, a successful zero AT_SECURE result and successful capget with both
   permitted words zero. It requires absent config, data and system
   roots for this narrow subset, including no installed plugin registry.
2. Actual cwd or its immediate parent. Verify getcwd and the working
   directory identity against the opened hierarchy. Reject nested markers
   or a stop file before ascending. Pin one user-owned, single-link regular
   .lando.yml with no group or other write bits, bounded to 1 MiB. Read via
   procfs and check the pinned object and pathname again. Require absence
   of other layers, .lando, lock and package markers. The source receipt
   contains little-endian mtime in ns, device and inode pairs for app and
   source, and the exact YAML bytes. Only the mtime and YAML digest enter
   the static-3 stamp. Derive the tooling key from the first 12 lowercase
   SHA-256 digits of the absolute app root.
3. The compiled version. Rebuild the expected static-3 record from authored
   bytes and observed absences. Require full canonical byte equality. Use
   the reprojected manifest and recheck roots, record bytes and the full
   source receipt before returning suggestions. Cache contents and CLI
   words supply no authority to open additional inputs.

Completion reads the current generation in
`apps/tooling-<root-key>-<generation>/commands.v1.json`. If that slot is
provably absent it can read the previous fixed
`apps/tooling-<root-key>/commands.v1.json` location. A fixed record must
still match the entire independently generated current body. A corrupt
or uncertain generation never falls back to the fixed slot. No named
copy or LCAC file is required by completion. Every acquired record must
be a same-user single-link
regular file, exactly 0600, at most 1 MiB. Walk from the filesystem root
without symlinks. Restrict ancestor ownership and writable directories,
allowing sticky administrative ancestors. Below the cache root reject
mount transitions. Read the pinned inode through procfs with O_NOATIME
and recheck its metadata and final pathname. Unsupported backends return a
miss. Invalid or stale metadata contributes no tasks, services or aliases.

## Verification

Configure the native checkout with LANDO_CORE_VERSION=4.0.0-dev+48d4e9187.
Run python3 -B readonly/acquire/check.py from discovery with the pinned
Blood 0.0.26, cached YAML dependency and a C compiler as a non-root Linux
user. The driver receives the unmodified synthetic gate environment. Only
the Python harness seeds and changes temporary inputs. It compares tree
snapshots across every invocation. No user environment is forwarded.

The six first-generation cases supply 24 expected Tab replies directly
from native/acceptance/cases.py. The fixture independently encodes JSON
instead of running any refresh. It also covers alternate roots, malformed
or recomputed records, unsupported installations and non-regular files.
The harness sets and verifies mode 0644 on the disposable cache record,
independent of creation umask.

This is a conservative correctness baseline. Reprojecting YAML increases
Tab cost. No cold-start target has been demonstrated. The reader shares
Config's process admission only. Its directory policy allows read and
search bits for other users and accepts overlay. The absence checks and
two receipt comparisons do not provide continuous custody or an atomic
snapshot. An identical-byte cache replacement can pass between reads.
Source identity covers the app and file, with no guarantee against inode
reuse, changes reverted between samples or changes after the final check.
The filesystem allowlist is limited to ext4, tmpfs, Btrfs, XFS and overlay
types and cannot attest an overlay's backing store. Run only in disposable
local trees in tests. Windows and macOS fall back to built-in completions.
Existing read-only records can be used only after full rederivation
and recheck.

## Built CLI regression

Build native with Blood 0.0.26 and set the build version to
4.0.0-dev+48d4e9187. Run `python3 -B cli_trial.py /path/to/lando` from this
directory. The test invokes the normal CLI with private temporary roots
and an independently seeded static-3 record. Filesystem snapshots bracket
every call. Linux inotify checks that rejected names and a rejected
Landofile symlink never open source or cache payloads. It also checks that
an actual 0644 cache record is refused without a payload open.

## Static tooling refresh

The native CLI supports the exact `app:cache:refresh --format=json`
invocation for the same static subset admitted by completion. It verifies
the startup policy and pinned source and derives both canonical static-3
records. The response gives the actual named JSON path, app, command count
and static service information. Node image references and the unversioned
Postgres default come from pinned bundled declarations. Artifact details for
other services are omitted. Typing this response does not build an app plan.

The root key is the existing twelve hex digits of the app-root digest.
The generation suffix is the full SHA-256 hex digest of
`static-3-generation-v1\0<source-identity-hex>\0<canonical-record-bytes>`
where the separators are NUL bytes. The identity covers the pinned app
directory and source file device and inode. The canonical record includes
the source stamp, current root, version and projected metadata. The
producer returns the real named path with the generation suffix. The
reader rederives its tooling path from current observations, with no
directory listing or mutable pointer.

Both generation slots are checked before publication. A slot must be
missing or byte-identical to the current rederived record. Existing
different bytes, unsafe modes, symlinks and uncertain observations cause
refusal. On Linux each missing slot is written and synced in an unnamed
inode, then linked into the pinned private cache directory without
replacement. The named slot is published first and rechecked before
attempting the tooling slot. The tooling slot remains authoritative for
completion. A retry can fill a missing slot if the other is still
byte-identical to current source. New observations derive new slots
without modifying previous generations or cleaning them up.

The pair has no atomic multi-file commit. A late failure can leave a valid
named record or empty private directories. The source and destination
rechecks are observations and provide no transaction across files.
Record visibility is atomic per file, without directory crash durability.
O_TMPFILE and procfs are required for publication. Fixed records hold no
inode receipt and can qualify only by current byte equivalence after the
same source rederivation. The current generation is checked before and
after any fixed-slot fallback.

With the build stamp above, run
`python3 -B generation_check.py /path/to/lando /path/to/pinned/reference`.
This separate qualification runs all seven historical scenarios through both
compiled entrypoints, including stale recompile and simultaneous retained
generations. It substitutes only the actual native JSON artifact path for
the reference binary artifact path in refresh comparisons. The official
historical gate is unchanged. It still expects fixed paths and reference
response bytes. The previous fixed-slot producer test, `refresh_check.py`,
belongs to the fixed-slot release at f1c638635. Legacy LCAC writes, runtime
plans, installed plugin activation, garbage collection and non-Linux
publication are outside this subset.
