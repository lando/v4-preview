# Recovery between native index saves

Run `python3 -B workflow/interruption.py /absolute/path/to/core/dist/lando`
as an unprivileged Linux user with Blood 0.0.26, the pinned YAML dependency
cached and the verified 48d4e9187 build receipt beside the reference.
This exercises the unmodified discovery package in a private temporary tree.
Only the scratch driver and synthetic app are generated.

At 4c3137080, index.blood publish writes the named JSON file first when
needed, then the tooling JSON. Each file gets its own durable replacement.
An interruption after the first save can leave different observations.
This is a source-derived fault injection, not an observed production outage.

For native completion, the tooling file is authoritative. read_index reads
only apps/tooling-<hash>/commands.v1.json and verifies its own record and
current dependencies. The named copy is a refresh output, not a second
input to this decision. read_index may retain stale alias policy for legacy
callers. complete_readonly discards all unproven contributions, including
aliases. Nothing in this test changes the default route.

The test seeds both genuine LCAC files, then native generation A with an
alias exclusion. It edits the task and removes the exclusion. Making only
the tooling directory nonwritable prevents the second save. It asserts the
named file contains B while tooling remains A. Tab returns no stale tasks or
services and restores the default alias without any filesystem mutation.
Explicit retry converges both records. Removing just the named JSON proves
Tab still consumes fresh tooling B and never repairs it. A second explicit
refresh restores the named copy. Both LCAC files remain byte-identical
throughout. A failure before the tooling save with unchanged dependencies
can still leave a valid prior generation, which is safe to keep reading.

Upstream command-index-writer.ts can reuse the independently validated named
LCAC payload during compilation. command-index-reader.ts and
command-index-cold.ts use the tooling LCAC path via readIndexedCommands.
None of those reads joins the files. No cross-file commit record is needed
for the tested reader contract. A future consumer combining both files
would need matching generation evidence or a single authoritative record.
This test covers neither process death during a rename nor concurrent writers.

## Conditional publication plan

The workflow scratch build includes transaction.blood. It has no write
operation. It is excluded from the shipping package. The existing fixture
publisher remains responsible for the physical interruption and recovery.

1. prepare_generation runs the static compiler, rechecks its dependency
   observation and encodes the canonical JSON record (at most 1 MiB).
   Refuse colliding named and tooling destinations. The only proposed
   filename is commands.v1.json. Both commands.bin files remain opaque.
2. Under continuous, independently established custody, supply one coherent
   CacheObservation. Bind the app and cache directory identities, current
   source observation, both expected directories, and both legacy identities
   with digests or an explicit verified absence token. An empty legacy token
   means unknown. For each JSON file assert Absent only on confirmed absence.
   Owned requires a validated native record for this app, version and slot,
   independent permission to replace it, a pinned object identity and SHA-256.
   A digest alone proves neither ownership nor permission. Reject unknown,
   foreign, aliased and unexplained mixed records. An already updated named
   copy with old tooling can resume under a fresh explicit observation.
3. stage_generation returns Refuse, Current or one pending operation.
   Current describes the supplied instant only. commit_intent compares the
   entire captured view with a second host observation and returns a
   ConditionalSave. Its destination selects exactly one of the two expected
   directories. Missing files require create-only semantics.
4. settle_generation requires a durable host receipt identifying the new
   object, and a fresh observation. Only the selected slot may change.
   Unknown outcome, mismatched identity or any other change means stop,
   release custody and reobserve on explicit retry. Never blindly undo a
   partial save. Tooling stays authoritative. Tab never attempts repair.

### Missing host capability

index.blood save unconditionally commits one AtomicFile after path-based
directory creation. No approved cache API combines pinned directory custody
and durable conditional replacement of an existing observed object. The
templates app publisher's RENAME_NOREPLACE only creates an absent name.
The templates fixture's exchange swaps an existing object before validation.
Neither is admitted here. A preflight stat followed by rename leaves a race.

A host must retain non-reusable identity pins across the operation and
serialize all relevant changes, including source and directory replacement,
or provide an equivalent atomic predicate over the expected view. Under that
protection it must stage a private regular file, ensure create-only or
replace-exactly-owned semantics, durably commit the file and directory and
return the installed identity. A cooperative lock alone cannot exclude an
uncooperative replacer. Without that authority no ConditionalSave may run.
Even with it this sequence would expose a named-only intermediate state.

### What the fixture proves

The existing interruption command now runs ten comparisons through a
compiled test peer. It records device/inode pairs and file hashes in the
stationary private tree. These model host receipts, without pinning live
objects or claiming persistence guarantees. Before refresh the proposed
hash matches the JSON subsequently produced for both A and B. The source
edit invalidates A's observation. The observed B/A split advances to
tooling. Explicit retry converges to B/B. On missing named repair the old
publisher unnecessarily replaces tooling with byte-identical data. Its
changed inode makes settlement refuse, while fresh restaging sees B/B.
In-memory controls vary ownership, custody, generation, legacy tokens,
receipt availability and same-byte replacement identity. They model races,
without exercising a concurrent writer. The physical test checks both genuine
LCAC files byte for byte and verifies 12 read-only completion replies.

Run python3 -B codec/check.py /path/to/pinned/source from discovery for the
separate bounded LCAC differential. It compares the approved isolated codec
against Bun. The JSON plan does not decode, migrate or rewrite legacy files.
