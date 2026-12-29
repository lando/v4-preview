# Read-only installation config observations

On Linux, the CLI supports two canonical JSON operations:

- `meta:config --source raw --format=json` returns an empty raw view when
  a stable no-follow lookup confirms absence.
- `meta:config get logLevel --source raw --format=json` selects one public
  field from a supported existing file.

Both accept `--source=raw`. Aliases, other selectors, merged settings,
validation, editing and execution are outside this boundary. The direct CLI
has no trusted switch for disabling user sources.

The closed, name-only environment inventory rejects duplicate and unknown
names and requires an explicit telemetry opt-out. For the selected read,
startup uses default renderer settings so the name preflight runs before
any admitted values are read.
Root precedence is the
nonempty explicit overrides (which must agree if both are set), then
`XDG_CONFIG_HOME/lando`, then `HOME/.config/lando`. Data, cache and plugin
root values are unused.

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
The observer pins procfs and reopens the checked
inode through the kernel fd link, with identity and stability checks.
The C interface supplies at most 256 complete bytes. Blood accepts only a
single plain `logLevel: <level>` entry and emits a fixed SDK token
(`none`, `error`, `warn`, `info`, `debug` or `trace`). It emits no raw document
or path. Unknown, unsupported and inaccessible states yield the generic
refusal. These observations confer no durable custody.

After the frozen native build, run from `native/` with `REFERENCE` set to
the compiled TypeScript CLI. Use a disposable directory for the C test.

```sh
python3 -B test-raw-installation.py "$REFERENCE"
python3 -B test-raw-log-level.py "$REFERENCE"
temp=$(mktemp -d)
cc -std=c11 -Wall -Wextra -Werror installation/host/test_document.c cli/raw_observation.c -Wl,--wrap=read -o "$temp/test-document"
"$temp/test-document"
```
