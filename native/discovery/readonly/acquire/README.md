# Read-only invocation cache acquisition

This Linux experiment has no shipping entry, publication path or manifest
change. The scratch build uses the CLI build stamp, CLI names-only scanner,
discovery's existing static compiler and generation planner, and the reviewed
openat2 and procfs helpers from installed/handles/observe.c. Compile lookup.c
as one translation unit. Do not separately link observe.c into this experiment.

## Three inputs

1. Immutable startup environment. Collect key names in a bounded buffer and
   read only root settings and the telemetry-disabled flag by value. Treat the
   profile path as opaque. Neither setting affects supported literal metadata.
   Refuse unknown LANDO_ overrides. Resolve direct and nested aliases, XDG
   and home defaults. Directories are hints. The reader derives device,
   inode and effective owner from the opened objects and refuses elevated
   or mismatched credentials. It requires absent config, data and system
   roots for this narrow subset, including no installed plugin registry.
2. Actual cwd. Discover the app, then derive the tooling directory from the
   first 12 lowercase SHA-256 digits of its absolute root. Only one ordinary
   .lando.yml and no .lando directory, lock or package markers are supported.
3. The compiled version. Rebuild the expected static-3 record from authored
   bytes and actual dependencies. Match canonical bytes before decoding the
   cache, compare the full root, reacquire the record and recheck the source
   observation. Cached identity, a recomputable proof, CLI arguments and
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
Tab cost. No cold-start target has been demonstrated. Source discovery and
the compiler still use path-based APIs. Directory and record checks are
observations, without continuous custody or an atomic snapshot. The two
record reads can accept an identical-byte replacement between reads.
The filesystem allowlist is limited to ext4, tmpfs, Btrfs, XFS and overlay
types and cannot attest an overlay's backing store. Run only in disposable
local trees. Windows and macOS are unsupported. Production dispatch and
independent host review remain outstanding. No official case passes solely
from this test because every case also requires successful refresh.
