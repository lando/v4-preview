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

## Public diagnostic projection

Use `config.project_canonical(content, public_names)` on one captured
canonical YAML layer. Supply a short allowlist of identifiers already
approved for public output by the caller. Never derive that list directly
from authored keys. An empty list is safe. Only approved simple service,
tooling and schedule names can appear in issue paths.

- `Validated` means the authored schema and transforms completed without
  issues. It cannot establish effective runtime configuration, authorize
  execution or permit printing the input.
- `Rejected(issue)` carries one conclusive public value issue. Use
  `issue.json(public_file)` for the SDK issue and `issue.remediation` for
  its enclosing LandofileWriteValidationError. Supply an already public
  path. The line and UTF-16 column identify the authored mapping key.
  The supported cases are cron, HTTP probe and deprecation URLs, and
  unambiguous relative Git paths.
- `SuppressedRange` identifies a rejected semver range. The SDK's parse
  message includes the original text. Keep it private. Only
  `config.range_remediation(public_file)` is projected.
- `Suppressed` withholds other rejected diagnostics, including multiple
  issues, unapproved names and ambiguous Git reasons. `Unknown` covers
  parser failures, aliases, merge keys, tags, includes, bounded checks
  without a decision and exhausted diagnostic budgets.

Only `Validated` can take the authored success branch. Retain the command's
independent acquisition, isolation and redaction checks.

`config.select_authored(doc, root, selector)` returns `Found(id)`, `Missing`
or `Unknown`. Apply it to the requested raw or folded root. Found IDs can
point to null or sensitive values. The caller must still approve every
selector and redact the output. The bounded subset supports simple dotted
keys, JSON-quoted keys and list indices. It refuses matches and appends.
Selection returns Unknown for any document arena containing aliases, YAML
merge keys, directives or a `_tag` key. These may require different raw
transport encoding or source provenance. Use a fresh arena per request.
The selector limit is 512 bytes and 64 segments.

Run `python3 -B test-projection.py /absolute/path/to/reference/lando`
with a trusted compiled reference. The disposable stdio-only adapter tests
the pure API against the acceptance fixtures. The 36 selector comparisons
cover six paths, two sources and three reference formats. Native checks
compare selection and presence only. The adapter prints no selected value.
No command route or renderer is installed by this package.
