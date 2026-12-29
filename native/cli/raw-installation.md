# Read-only installation config observations

On Linux, the CLI supports two canonical operations:

- `meta:config --source raw --format=json` returns an empty raw view when
  a stable no-follow lookup confirms absence.
- `meta:config get KEY --source raw --format=json` selects one public
  field from a supported existing file. The selected view also accepts
  `--format=yaml`. The format flag is required. Requests with a missing
  or unsupported format or additional arguments receive a generic refusal
  before global flags are parsed.

Both accept `--source=raw`. Aliases, other selectors, merged settings,
validation, editing and execution are outside this boundary. The direct CLI
has no trusted switch for disabling user sources.

The closed, name-only environment inventory rejects duplicate and unknown
names and requires an explicit telemetry opt-out. For the selected read,
startup uses default renderer settings so the name preflight runs before
any admitted values are read. Nonempty explicit root overrides take
precedence and must agree if both are set. Next come
`XDG_CONFIG_HOME/lando` and then `HOME/.config/lando`. Data, cache and
plugin root values are unused.

The OS-opened physical cwd anchors both observations. It must be a private
directory owned by an ordinary unprivileged process user on tmpfs, ext4-family,
XFS or Btrfs. The observer checks cwd reachability and identity before and
after traversal. The configured root must be cwd, a direct child, or
`.config/lando` under cwd. Traversal requires owner-searchable directories
owned by the process user with no group or other write bits. It follows no
symlinks or mount crossings below cwd. Reads additionally check matching
real, effective and saved user and group IDs.

The existing-file operation requires an owned local regular file with a
single hard link and mode 0400 or 0600. It also requires confirmed absence
of `config.d`, whose settings can affect reference rendering and diagnostics.
The observer pins procfs and reopens the checked inode through the kernel
fd link, with identity and stability checks. The C interface supplies at
most 256 complete bytes.

The selected view uses the pure config parser and compiled settings schema
to check a complete plain block YAML document. Nested mappings accept
valid YAML indentation made of spaces. Every entry must be an approved
public setting with a supported scalar:

- `logLevel` accepts the strings `none`, `error`, `warn`, `info`, `debug`
  and `trace`.
- `telemetry.enabled`, `router.enabled` and `router.portHelper` accept
  the booleans `true` and `false`.
- `router.httpPort` and `router.httpsPort` accept decimal integers from
  1 through 65535.

A missing field omits `value` from the result. The CLI emits no raw
document or path. Unknown, unsupported and inaccessible states yield the
generic refusal. These observations confer no durable custody.

Run the frozen root tests from `native/` to exercise the compiled routing
and pure parser/schema gates. Set `SOURCE` to the pinned reference
checkout and `REFERENCE` to its compiled TypeScript CLI for the schema
and raw-view differential checks. Use a disposable directory for the C
test.

```sh
./test.sh
python3 -B test-config-description.py "$SOURCE" "$REFERENCE"
python3 -B test-raw-installation.py "$REFERENCE"
python3 -B test-raw-log-level.py "$REFERENCE"
python3 -B test-raw-settings.py "$REFERENCE"
temp=$(mktemp -d)
cc -std=c11 -Wall -Wextra -Werror installation/host/test_document.c cli/raw_observation.c -Wl,--wrap=read -o "$temp/test-document"
"$temp/test-document"
```
