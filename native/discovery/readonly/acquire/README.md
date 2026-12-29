# Read-only invocation cache acquisition

This Linux experiment has no shipping entry, publication path or manifest
change. The scratch build uses the CLI build stamp, CLI names-only scanner,
discovery's static compiler, Config's ordinary() from cli/raw_observation.c
and the openat2 and procfs helpers in installed/handles/pinned.h. Compile
lookup.c and raw_observation.c as separate translation units. The scratch
harness also links both with observe.c and checks for unique definitions
with and without handle support.

## Three inputs

1. Immutable startup environment. Collect key names in a bounded buffer and
   read only root settings and the telemetry-disabled flag by value. Treat the
   profile path as opaque. Neither setting affects supported literal metadata.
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
   source receipt before returning suggestions. Cached identity, a recomputable proof, CLI arguments and
   caller-supplied descriptors never establish permission.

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
The broader-mode check is conditional on creation umask. No chmod is used.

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
local trees. Windows and macOS are unsupported. Production dispatch and
independent host review remain outstanding. No official case passes solely
from this test because every case also requires successful refresh.

## Actual CLI trial

Run `python3 -B cli_trial.py` from this directory with Blood 0.0.26 and
the pinned dependencies available locally. It stages the committed CLI
in a disposable tree and binds the reader at its early completion branch.
Only that build uses the trial binding. The shared environment parser
receives the complete startup frame from the existing C adapter. The trial
requires a verified explicit telemetry opt-out and retains every name for
policy validation. The regular compiler still uses its existing policy.
The staged discovery package consumes the pure support parser with zero
grants. The CLI binds the existing read-only C helpers with its current
capability set.

The test invokes that CLI with synthetic roots and an independently seeded
canonical static-3 record. It checks cache hits, built-in fallback, stale
source, corrupt and missing records, and refusal under uncertain startup
settings. Filesystem snapshots bracket each call. The temporary binary is
a local integration trial. Shipping routing and refresh remain separate.
