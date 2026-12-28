# Native discovery

Blood 0.0.26, tested on Linux x86-64 with Clang 19. No external packages.
The checked-in catalog lets the binary build and run without Bun. From this
directory run

```sh
blood --frozen build discovery.main --release -o /tmp/discovery
/tmp/discovery __internal:complete 1 bash 1 lando star
./check.sh /absolute/path/to/compiled/lando
```

The comparison suite runs both executables with synthetic homes, explicit
roots and a restricted PATH. Use the compiled reference from 48d4e9187.
For the CLI-only reference build, the repository's container helper stubs
suffice. The test asks the reference to refresh from YAML and independently
supplies the expected compiled manifest to the native harness. It compares
exit status and both pipes and checks that native reads leave the fixture
tree unchanged. It doesn't exercise a native YAML compiler.

## Integration

* Use `roots()` for Linux environment and XDG defaults or pass a `Roots`
  from the configuration service. `find_app(cwd, data)` follows regular-file
  markers, considers six YAML/TypeScript layer pairs before the stop file,
  and walks at most 64 parents. It excludes the global app directory and
  scratch subtree. A missing index inside an app is distinct from being
  outside an app.
* The compiler calls `snapshot(paths, root, deps)` **before** reading inputs,
  then `publish(paths, root, version, manifest, before)` after successful
  compilation. Use the canonical root, actual product build version and the
  complete dependency list. If new dependencies are discovered, repeat with
  those included. Never publish after a constraint failure. An empty snapshot
  or false result means skip caching. IO errors propagate to the caller.
* `Manifest` carries the app name, service names, tasks, effective alias policy
  and dependencies. A task name omits the leading app namespace. Include
  disabled tasks with ready=false so they keep ownership. Provide normalized
  inputs, including any implicit confirmation flag, and no defaults or secrets.
  Files are app-relative and include optional absent inputs. Environment names
  are observed with missing distinct from empty. Keep global configuration
  aliases separate from stale app metadata when composing policies.
* `discover_in(paths, cwd, version)` returns an `Index` with status outside,
  unproven or fresh. `commands(index.manifest)` and `resolve(entries, name)`
  expose both accepted and offered spellings. `answer(before, current, index)`
  returns protocol bytes including the final newline. `run(args, version)`
  takes argv without the program, including __internal:complete. `script(shell)`
  returns the shell adapter without a final newline. The standalone entry's
  seed command, synthetic version and minimal completion command are test
  harnesses. Do not expose seed as a product command.

## Storage and invalidation

The new files are `apps/<sanitized-name>-<root-hash>/commands.v1.json` and
`apps/tooling-<root-hash>/commands.v1.json` under the cache root. The hash is
the first 12 hex digits of SHA-256 of the canonical root. The writer skips
an identical named file and always republishes the tooling file. Each uses
a mode 0600 sibling temporary file, fsync, rename and directory sync.
Completion only reads the tooling file. Leave LCAC commands.bin untouched.
The first successful native compilation must rebuild a missing native cache.
No conversion service, projection, sidecar digest or Bun process is involved.

The checksum detects corruption, not hostile replacement. Use trusted
user-owned cache directories. The proof binds version, root, manifest and
observations. Source or dependency changes, lock changes, identity changes,
missing/added layers and environment changes invalidate app entries. A
structurally valid matching-version record retains its alias policy on stale
observations. A corrupt record contributes nothing. Conflicting layer forms,
symlinked inputs and over-limit inputs decline cache use. Limits are 1 MiB
per file and index, 256 declared files totaling 16 MiB, 32 path components,
256 environment names, 1000 services, tasks and custom bindings each.

## Coverage boundaries

The bundled catalog has 104 built-ins, 15 plugin descriptors and help.
To refresh it after codegen, run `bun generate.ts > catalog.blood` here.
This maintainer step uses static descriptors only. It reads no app fixture.
The native runtime resolves ownership, aliases, cursor position, choices,
flags, config keys and fallback. Four shell scripts come from the reference.

The following remain outside this package or incomplete.

* The host must supply compiled tasks and dependency lists. No live plugin
  loading, installed plugin selection, installation YAML discovery, global
  policy merge, version constraint evaluation or whole-environment tracking.
* Script edits invalidate the full index instead of dropping just changed
  commands. Cache freshness is stricter on mtimes and identity bytes.
  No cross-process lock spans compilation. Dependencies outside the app,
  source symlinks and project symlinks cannot be proven fresh.
* The cursor parser does not cover every dispatcher policy, bracketed config
  selectors, tuple indices or every Unicode formatting control. Script output
  is tested byte-for-byte. Shell installation and interactive activation are
  separate workflows.
* Only Linux x86-64 was built and exercised. No macOS, Windows, Linux ARM,
  WSL-specific or other platform verification.
