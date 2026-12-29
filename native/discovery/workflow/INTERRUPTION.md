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
