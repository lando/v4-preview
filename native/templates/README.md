# Native templates

This is a standalone Linux x86-64 package for the Blood rewrite. It handles
two reviewed new-project workflows. See [the acceptance inventory](INVENTORY.md)
for excluded paths, source counts and prerequisites.

## Build and check

Put Blood 0.0.26 and Clang 16+ on PATH. Use Python 3.11+ with PyYAML 6
for generation and tests. From this directory run `./test.sh`, or run
`./build.sh` for the release binary alone. The generator reads the reference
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
```

The list is the offline bundled catalog. Six templates are visible for
discovery only. The standalone CLI supports plain text and the v4 JSON
envelope. It omits the picker, decorated UI, remote index, shared redaction
and global flags beyond JSON format and prompt suppression. Use synthetic,
non-sensitive names. An interactive Drupal module run needs an explicit
answer or `--yes`. Unknown flags, other template sources and existing
destinations fail before publication. Some unsupported cases have native
diagnostics and exit 1 rather than the full CLI's specific error fields.

## Integration

- Generate ignored `app/catalog.blood` via the build script before compiling.
  The package has no external Blood dependencies. The parent dispatcher can
  call `templates.run(argv)` with the subcommand at index zero, providing
  `templates.Publication` and `std.sys.Stdio`. The standalone `templates.main`
  gets its arguments from `std.sys.Env`. Allow FFI for the package.
- Blood prepares paths, bytes and receipts. The C service provides terminal
  detection, physical cwd and publication. Its private plan format is UTF-8
  path and content pairs, each string NUL terminated. It accepts at most
  16 ordinary text files with at most one directory each. Dry runs with an explicit destination check
  the plan and occupancy without writing. Validation without a destination assumes a missing folder. Apply uses a private wrapper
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
