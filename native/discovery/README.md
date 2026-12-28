# Native discovery

Blood 0.0.26, tested on Linux x86-64 with Clang 19. The sibling config
package supplies typed authoring and pins its YAML dependency.
The checked-in catalog lets the binary build and run without Bun. From this
directory run

```sh
./workspace.sh fetch
./workspace.sh build discovery.main --release -o /tmp/discovery
/tmp/discovery __internal:complete 1 bash 1 lando star
./check.sh /absolute/path/to/compiled/lando
```

The temporary workspace copies the config and discovery Blood sources and
config lockfile into a disposable directory. It moves the toolchain pin to
the workspace declaration because Blood forbids pins in member packages.
For foundation integration, register both packages as siblings under the
same workspace, move that pin and the locked YAML dependency to the root
and grant discovery Fs, Stdio and Env. No process capability is needed.

The comparison suite runs both executables with synthetic homes, explicit
roots and a restricted PATH. Use Bun 1.5.0, the generated reference workspace
and a compiled reference from 48d4e9187. The repository's container helper
stubs suffice. Both executables compile the same authored YAML. Only the
test oracle uses Bun to inspect the reference LCAC payload. It compares
services, task metadata and input choices. Shell requests compare exit
status and both pipes and check that native reads leave fixtures unchanged.

## Static refresh

Call `discovery.refresh_static(paths, cwd, version)` with trusted absolute
roots, the invocation directory and actual product build version. It returns
a `Manifest` after publication. Handle `discovery.Unsupported`,
`config.Diagnostic` and `std.sys.IoError` separately. The standalone
`refresh-static` harness prints the manifest or exits 1 with a generic
diagnostic. Completion never calls refresh. The old seed entry has been
removed.

The static compiler observes the six layer pairs in discovery order and
passes the captured bytes to `config.parse`, `config.merge` and `config.decode`.
It rechecks the snapshot before publication. A profile change must invalidate
existing observations. The static-1 profile supports the following cases.

* An explicit name and literal YAML with optional services, tooling and
  commandAliases. Identifiers start with a lowercase ASCII letter and use
  lowercase letters, digits, underscores or hyphens, up to 128 bytes.
* Service declarations containing only type, limited to node:22, node:24,
  node:26 and redis:7. Includes the npm, npx and redis-cli wrappers.
* Disabled tasks and literal string commands with an explicit service or
  quoted `:host`. Includes public descriptions, summaries, positional and
  flag choices, one-letter flag aliases, required arguments and booleans.
  Commands are never run or copied into the index.
* Alias enablement, excludes and unambiguous custom bindings to ready tasks.

Refresh declines expressions, non-ASCII and control characters in scalar
values, directives, includes, TypeScript, version constraints, recipes,
unknown fields, sensitive inputs, defaults, script discovery and ambiguous
names. It requires absence of package.json, .yarnrc.yml, .lando.lock.yml,
.lando/scripts and .lando/plugins. It also checks config.yml, config.d,
global.config.yml and user and system plugin directories for absence.
Unrecognized LANDO_ environment overrides decline this profile. These
conservative guards apply again on cold reads. Fixing or removing a
dependency can restore freshness only when every observation matches.

## Integration

* Use `roots()` for Linux environment and XDG defaults or pass a `Roots`
  from the configuration service. `find_app(cwd, data)` follows regular-file
  markers, considers six YAML/TypeScript layer pairs before the stop file,
  and walks at most 64 parents. It excludes the global app directory and
  scratch subtree. A missing index inside an app is distinct from being
  outside an app.
* Lower-level compiler integrations call `snapshot(paths, root, deps)` **before** reading inputs,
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
  returns the shell adapter without a final newline. The standalone entry uses a
  synthetic version for testing. Keep its harness commands out of dispatch.

## Storage and invalidation

The new files are `apps/<sanitized-name>-<root-hash>/commands.v1.json` and
`apps/tooling-<root-hash>/commands.v1.json` under the cache root. The hash is
the first 12 hex digits of SHA-256 of the canonical root. The writer skips
an identical named file and always republishes the tooling file. Each uses
a mode 0600 sibling temporary file, fsync, rename and directory sync.
Completion only reads the tooling file. Leave LCAC commands.bin untouched.
The first successful native compilation must rebuild a missing native cache.
No conversion service, projection, sidecar digest or Bun process is involved.

The checksum detects accidental corruption. Never use cache contents to
authorize or execute a task. Use trusted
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

* Other profiles require a separate host compiler. No live plugin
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
