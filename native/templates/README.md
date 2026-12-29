# Native templates

This is a standalone Linux x86-64 package for the Blood rewrite. It handles
five bundled new-project workflows and two isolated add previews. See [the acceptance inventory](INVENTORY.md)
for excluded paths, source counts and prerequisites.

## Build and check

Put Blood 0.0.26 and Clang 16+ on PATH. Use Python 3.11+ with PyYAML 6
for generation and tests, plus a C compiler available as `cc` for FFI tests.
The frozen build requires the YAML dependency from `../config/package.lock`
in the Blood cache. The build stages the pure config sources in `.local/config`
and checks that the two locks match. If a config source is renamed or
removed, inspect the unexpected entry and move the old generated
`.local/config` aside before rebuilding. From this directory run `./test.sh`, or run
`./build.sh` for the release binaries alone. The generator reads the reference
checkout at build time. Only the executable is needed at runtime, on a system
with glibc and Linux renameat2 support. Distributors must include the Blood
license, Unicode license and third-party notices alongside the product.

Example commands from a disposable working directory, with the absolute path
to the built `dist/templates` executable in `$cli`:

```sh
"$cli" recipes
"$cli" templates --format=json
"$cli" templates:describe drupal-module
"$cli" templates:validate hugo my-site
"$cli" create hugo my-site --yes
"$cli" create drupal-module site-news --project=site_news --dry-run
"$cli" create node-postgres example --name my-api --yes
"$cli" create mean api --node=24 --redis=true --dry-run
"$cli" create rails blog --answer=database=sqlite --yes
```

All eight bundled descriptions are available. The usage lines describe
upstream commands. Mailpit, Redis and Plugin remain disabled for creation.
See [the separate preview](PREVIEW.md) and [the SDK starter](PLUGIN.md). The standalone CLI supports plain text and the v4 JSON
envelope. It omits the picker, decorated UI, remote index, shared redaction
and global flags beyond JSON format and prompt suppression. Use synthetic,
non-sensitive names. Interactive prompts require explicit
answers or `--yes` to accept defaults. Unknown flags, other template sources and existing
destinations fail before publication. Some unsupported cases have native
diagnostics and exit 1. Invalid options omit the supplied value because the
standalone CLI lacks the shared redactor.

## Reference checks

The default suite checks the release executable against captured output
hashes for 11 recipe combinations. Set `LANDO_TEMPLATE_REFERENCE` to the
absolute path of a trusted reference executable or wrapper before running
`./test.sh` for 39 recipe comparisons and 22 additional checks of descriptions,
add plans and failure tags. The reference must honor the
test's working directory and disposable Lando roots. This gate compares
parsed JSON envelopes, exact file bytes, permissions and project contents.
It never runs generated code, starts an app or installs plugins.

Use `reference_fixture.Fixture.run` for every exploratory comparison too.
It creates disposable roots and checks the child environment before launch.
Do not source shell setup files. The allowlist disables Lando telemetry via
`LANDO_CONFIG__TELEMETRY__ENABLED=false`. This is configuration isolation
only. It cannot restrict filesystem or network access by an executable.

The five inert inputs in `recipes/` come from the TypeScript CLI at
`c5f904d84f19985756f8cd1db488d12168828f34`. To review a change, create each
recipe template with `--name seedapp --yes` in a new disposable folder.
In the emitted Landofile, replace only the name scalar and recipe option
values with `@NAME@`, `@NODE@`, `@REDIS@` or `@DATABASE@`, preserving comments.
For Node + Postgres copy server.js verbatim and replace the quoted package
name with `@NAME@`. MEAN and Rails instead use their authored replacements.
Review the entire output, including producer digests, before updating the
input pins in `recipes.py` and the reference hashes in `test_recipes.py`.
A changed SDK serializer or producer algorithm may require recapture even
if the pinned recipe inputs stay the same.

## Integration

- Generate ignored `app/catalog.blood` and `preview/declarations.blood` via the build script before compiling.
  Only the preview depends on config and YAML. The parent dispatcher can
  call `templates.run(argv)` with the subcommand at index zero, providing
  `templates.Publication` and `std.sys.Stdio`. The standalone `templates.main`
  gets its arguments from `std.sys.Env`. Allow FFI for the package.
- Blood prepares paths, bytes and receipts. The C service provides terminal
  detection, physical cwd and publication. Its private plan format is UTF-8
  path and content pairs, each string NUL terminated. It accepts at most
  16 ordinary text files with at most one directory each. The final argument
  of `lando_template_publish_v2` must equal 1 to permit the root .lando.yml.
  Only the three bundled recipe paths request this. Dry runs check occupancy
  without writing. Validation without a destination assumes a missing folder.
  Apply uses a private wrapper
  under the working directory and a single no-replace directory rename.
  Return codes 0 through 4 mean success, refused destination, invalid plan,
  I/O failure, and published with failed parent sync.
- Use only a trusted working directory and a missing single folder directly
  beneath it. The current subset rejects non-ASCII paths, dot-prefixed
  destinations, reserved device names, colons, trailing spaces or periods,
  symlinks and occupied or empty existing directories. No ancestor creation,
  overwrite, managed-file journal integration, cancellation or recovery of
  orphaned staging directories is implemented.
- `templates.bundled_hunk_id` is a tested SDK helper for validated inputs
  only. Blood lint reports it as unwired until migration planning is connected.

## Fixture transactions

[The in-memory transaction tests](fixture/README.md) model review, ownership,
stale reads and rollback for Redis and Mailpit. Their temporary probe is
excluded from both release binaries. Existing-project writes remain disabled.
