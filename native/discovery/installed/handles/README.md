# Installed metadata handle contract

This disconnected probe tests acquisition for display only. Run
`python3 -B handles/check.py /path/to/reference/source` from discovery/installed
with the same Linux, Blood, YAML and verified reference prerequisites as the
composed fixture, plus a C11 compiler and procfs. It compiles an isolated
driver. No shipping package, CLI route or SDK file changes.

## Caller contract

A trusted host supplies three distinct, already validated directories in
system, user, app order. They are the parents of the plugins directories.
Each LandoAnchor borrows an open directory descriptor, canonical absolute
path and expected device/inode. The caller owns the descriptors and strings
and keeps them immutable through finish or discard. No root comes from a
registry, argument to the completion CLI, cache or environment lookup.
The caller must separately establish the current app, path policy, eligible
local filesystem, trusted ancestry and applicable disable/alias settings.
Only same-effective-user roots are supported. A missing anchor is unknown,
including when the system installation cannot be inspected.

1. Call lando_begin. NULL means unknown. Each binding must agree with both
   its open descriptor and the canonical directory name.
2. Call lando_read with no directory for each registry. Missing plugins or
   registry below a validated parent means absent. Complete yields bounded
   provisional bytes. A registered package is required and cannot be absent.
   Unknown invalidates the whole session. The caller must ignore the output
   buffer except for the returned length on complete.
3. Blood parses the full registry, derives one scoped package directory
   per validated name, rejects duplicate claims and checks the registered
   path for equality. The C reader never opens a registry-provided path.
   It only accepts one component and fixed registry.json or package.json.
   Bounds per scan are 32 registrations per scope, 32 KiB per registry,
   16 KiB per package and 256 KiB total. The SDK checks identity and schema.
4. lando_stable checks the provisional first traversal. Retain that scan
   through the second traversal and check it again after the second.
   lando_finish consumes the scan and rechecks all requested identities,
   including absent entries and anchor bindings. On early exit use
   lando_discard. Neither function closes borrowed descriptors. A successful
   finish alone does not prove package coverage. Require two successful
   full Blood traversals with equal bytes and absence states, then require
   successful SDK selection before exposing suggestions.

## Limits and evidence

Linux openat2 rejects symlinks and confines descendants beneath the handle
without mount crossings. A private O_PATH pin is reopened through its own
numeric descriptor on verified procfs after regular-file validation. No
descriptor enumeration is performed. Missing syscall support, missing
required procfs access, invalid bindings and uncertain reads fail closed.
The test compiles an explicit unavailable backend. It does not test macOS,
Windows or Wasm. Linux deployments with different ownership or permissions
may also be refused.

The host in fixture.c is single-request test glue with inherited descriptors
from a disposable tree. The reusable C implementation has no global session
or compiled paths. A second test peer uses unrelated anchor names. A pipe
barrier permits a different process to replace or edit files after reading
and before finish. These controlled overlaps include byte-identical inode
replacements. The checks cannot establish a coherent snapshot against
arbitrary concurrent writers, timestamp reuse or changes after a final
check. There is no atomicity, trust or execution guarantee.

The comparison uses the three installed completion probes and the two
completion steps of unregister from acceptance/next_cases.py. It reproduces
registry and manifest data without creating index.ts. Missing registry
behavior follows engine/src/plugins/installed-registry-file.ts. Only the
reference and native completion protocols run. No help, provider, plugin
module, cache index or network operation is used by the reader. The adapter
uses an unproven app index and an empty disabled list. A future host must
bind all three scopes to current installation and app policy, discard any
unknown observation and pass only eligible display metadata into discovery.
These are fixture results and confer zero shipping gate credit.
