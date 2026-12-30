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

Only apps/tooling-<key>/commands.v1.json is consumed. No named copy or LCAC
file is required. Every acquired record must be a same-user single-link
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
The shipped main has no static-3 producer or refresh binding. Existing
read-only records can be used only after full rederivation and recheck.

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
the startup policy and pinned source, derives the tooling record, and
creates only the tooling slot. An exact current index is a no-op.
An occupied mismatched slot is refused. No removal or replacement is
attempted. The JSON response reports the app and number of indexed tasks.

On Linux the producer requires an owned cache parent and private 0700
cache subdirectories. Missing cache, apps and tooling directories can be
created beneath pinned parents. Record bytes are written and synced in an
unnamed inode, then published via a no-replace hard link after checking
the directory identities and reobserving the exact source. The operation
requires O_TMPFILE and procfs. Publication is atomic for the one record.
A race or failure after directory creation can leave empty private
directories. Source and destination rechecks are observations without
a shared transaction. Full crash durability is outside this contract.

Run `python3 -B refresh_check.py /path/to/lando` with the build stamp above.
The test drives all seven historical scenarios through the real entry point
without seeding indexes. It verifies first publication in each scenario,
subsequent completion, refusal to replace the stale recompile slot, and
unchanged trees on admission failures. The official historical gate also
requires the named index and reference refresh response. This slice earns
no full workflow credit. Legacy LCAC, installed metadata, runtime plans and
non-Linux publication are outside the supported subset.
