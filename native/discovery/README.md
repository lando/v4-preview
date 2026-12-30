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
Discovery grants the pure config dependency no capabilities. The discovery
entry itself uses Fs, Stdio and Env. Its captured-byte fold calls
`config.document()`, `config.parse`, `config.merge` and `config.decode`.
The standalone workspace does not need configcli.

The comparison suite runs both executables with synthetic homes, explicit
roots and a restricted PATH. Use Bun 1.5.0, the generated reference workspace
and a compiled reference from 48d4e9187. The repository's container helper
stubs suffice. Both executables compile the same authored YAML. Only the
test oracle uses Bun to inspect the reference LCAC payload. It compares
services, task metadata and input choices. Shell requests compare exit
status and both pipes and check that native reads leave fixtures unchanged.

## Trusted host observation

Blood 0.0.26 exposes only key/value environment enumeration. Discovery
never uses it. On each invocation the trusted host must supply a complete
snapshot of environment **names** and the absolute resolved system plugin
root from the same immutable launch context as the other roots. Pass
`with_installation(paths, Installation { environment_names: names,
system_plugin_root: system, complete: true })` to `refresh_static` and
`discover_in`, or wrap it in `.Some` for `run_in(args, version, paths)`.
The host must guarantee completeness. A caller lying about an omitted key
cannot be detected by the compiler. Never accept this assertion from a
project, cache, ordinary command argument or environment variable.

Without a trusted source, leave installation absent. The default `roots()`,
`run()`, `discover()` and standalone CLI cannot prove static indexes.
Refresh declines and app completions stay unproven. Missing, incomplete,
malformed or duplicate names and unknown LANDO_ overrides fail closed.
Only the dedicated `discovery.fixture.main` test binary takes a synthetic
observation from the test runner that constructs the child's entire
environment. Never ship this test entry. The compiler, publisher and
indexed reader require only Fs. No environment name list is stored.

## Opt-in native host

`./workspace.sh host /tmp/discovery-host` builds a separate review executable.
`./host/check.sh /absolute/path/to/compiled/lando` checks its C boundary and
runs both CLIs in disposable directories with explicit synthetic environments.
The default workspace and routing do not link this adapter.

At startup `host/main.blood` provides the private Names service once, before
threads or any environment changes. The caller must keep the environment
immutable. The only FFI symbol, `lando_environment_names_v1`, scans Linux
environ or Darwin's _NSGetEnviron by byte up to the first equals sign per
entry. It returns the length of a newline-terminated names buffer. Zero
means discard the entire buffer. Empty, malformed, duplicate, invalid UTF-8
or over-64-KiB inventories fail closed, as do unsupported platforms. Neither
names nor environment contents are logged. The resolver separately reads
only home, XDG and user/system root settings by value. It rejects ambiguous
aliases, nonabsolute resolved roots, ASCII controls and parent segments.
The default system plugin root is `/usr/local/share/lando`.

The host passes observed roots to `refresh_static` or `run_in`. Its private
`refresh-static` command returns 0 on success or 1 on refusal without output.
The host uses a separate version string `discovery-host-1` for testing.
Production integration needs the real version and the same startup and
installation scope guarantees. No task execution or authorization is provided.

## Static refresh

Call `discovery.refresh_static(paths, cwd, version)` with trusted absolute
roots, the invocation directory and actual product build version. It returns
a `Manifest` after publication. Handle `discovery.Unsupported`,
`config.Diagnostic` and `std.sys.IoError` separately. The fixture
`refresh-static` harness prints the manifest or exits 1 with a generic
diagnostic. Completion never calls refresh. The old seed entry has been
removed.

The static compiler observes the six layer pairs in discovery order and
passes the captured bytes to `config.parse`, `config.merge` and `config.decode`.
It rechecks the snapshot before publication. A profile change must invalidate
existing observations. The static-3 profile supports the following cases.

* An explicit name and literal YAML with optional services, tooling and
  commandAliases. Identifiers start with a lowercase ASCII letter and use
  lowercase letters, digits, underscores or hyphens, up to 128 bytes.
* Service declarations containing only type, limited to node:22, node:24,
  node:26, redis:7, postgres, php:8.4, localstack, mailpit and memcached. Includes
  npm, npx, redis-cli, psql, composer and awslocal wrappers. Toolbox requires
  version evaluation and a pinned service image outside this profile.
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

* Use `roots()` for Linux XDG or macOS Library defaults or pass a `Roots`
  from the configuration service. `find_app(cwd, data)` follows regular-file
  markers, considers six YAML/TypeScript layer pairs before the stop file,
  and walks at most 64 parents. It excludes the global app directory and
  scratch subtree. A missing index inside an app is distinct from being
  outside an app.
* `snapshot(paths, root, deps)` and `publish(paths, root, version, manifest,
  before)` accept only the current fixed static dependency profile with a
  complete installation observation. Old, blank and modified dependency
  profiles and nonempty environment dependencies are unproven. Recompile
  through `refresh_static` to replace a legacy native record. Empty snapshots
  or false publication results mean skip caching. IO errors propagate.
* `Manifest` carries the app name, service names, tasks, effective alias policy
  and dependencies. A task name omits the leading app namespace. Include
  disabled tasks with ready=false so they keep ownership. Provide normalized
  inputs, including any implicit confirmation flag, and no defaults or secrets.
  Files are app-relative and include optional absent inputs. Keep global configuration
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
source observations when the host proof is still available. A corrupt record contributes nothing. Conflicting layer forms,
symlinked inputs and over-limit inputs decline cache use. Limits are 1 MiB
per file and index, 256 declared files totaling 16 MiB, 32 path components,
1000 services, tasks and custom bindings each.

## Coverage boundaries

See [the isolated cache comparison](workflow/README.md) for the seven
synthetic refresh and completion workflows and their filename difference.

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

## Read-only completion candidate

A trusted host can call `discovery.complete_readonly(args, version(), paths)`
with the CLI's generated version and an `Option<Roots>` from the same
immutable startup context. Supply normalized absolute roots in trusted
directories. Use `.None` when the observation is incomplete. This entry
handles only the internal completion protocol. Unlike the existing
`run_in` path, it discards stale alias policy along with stale commands.
It uses Fs and Stdio, reads no environment settings and never refreshes,
repairs, authorizes or executes anything. Blood's Fs grant includes write
operations, so read-only behavior is enforced by the call path and tests.
The integrated CLI uses the pinned invocation reader described in
[read-only invocation cache acquisition](readonly/acquire/README.md).

Run `python3 -B readonly/check.py` with the pinned YAML dependency cached.
It configures two scratch consumers using the default and a custom CLI
stamp, independently encodes disposable static-3 records, and checks bytes
and timestamps across completion requests. The fixture is synthetic.
Checksums detect corruption and cannot establish who wrote a record.

The reader fixture runs the root configurator, so it copies config/configcli
and includes the staged .local/configcli sibling. Discovery still depends
only on the pure `../config` package with `caps: []`.
