# Native config integration

Use `config.document()` to create the arena. `parse` consumes supplied YAML
bytes and source labels. Fold layers using `merge` and call `decode` or
`inspect` on the folded root. The latter resets its output report each time.
A missing root with `inconclusive` set means native coverage or the diagnostic
budget was exhausted. A truncated report holds at most 64 issues. Never infer
success from the list of visible issues alone.

The CLI returns 2 for inconclusive inputs. Eight SDK checks use bounded
native predicates. Cron supports five fields, named schedules and clock-aligned
steps. Version ranges cover common npm syntax up to 192 bytes. Git locators
cover common absolute paths, SCP and URL forms. HTTP probes enforce stricter
syntax than deprecation links. Cron and locator checks stop at 4,096 bytes.
Unclassified inputs include unusual npm wildcard combinations, Unicode
whitespace, internationalized host names and ambiguous URL authorities.
These checks only classify authored YAML. They neither resolve external
addresses nor authorize runtime operations.
The shape-only `validate` function skips assignment and transformation stages.
The CLI's `validate` command uses `decode`.

Run `./check.sh` with Blood 0.0.26 and the repository's Bun dependencies.
It compares the checked-in strict schema with the generated projection and
builds a second experimental executable only in disposable storage. Counts
prefixed with `experimental.` characterize cases the strict binary refused.
Never distribute that executable or substitute its output after a refusal.

## Package boundary

The top-level Blood files form the pure `config` package with `caps: []`.
`config.Config` holds a document and root ID. The external test package
`consumer/` exercises the public API with an empty capability grant.
`configcli/` owns directory acquisition and the standalone command.
`configcli.directory(root, omit_local)` needs only Fs and returns
`config.Config`. The entry point `configcli.main` also needs Stdio and Env.
The pure package has no entry point.

The standalone script stages all three packages in a disposable workspace,
inherits Blood 0.0.26 from that workspace and uses the frozen YAML lock.
Run with a populated Blood package cache and the repository Bun dependencies.
Only the temporary experimental build replaces the staged strict schema.

## Root and discovery consumers

The root workspace stages config, configcli and discovery as siblings in
`.local/`. The CLI's authored views use the pure config API after their own
bounded reads and redaction checks. The separate diagnostic fold uses
`configcli.directory` for directory acquisition. Discovery grants config no
capabilities and supplies its captured YAML bytes directly.

Keep the CLI's filesystem grant out of the SDK inspection host. Its metadata
fixture stages the workspace members to exercise the production router, with
no dependency on their I/O entry points.
