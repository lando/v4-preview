# Lando native CLI

Development build for Linux x86-64. Keep your working CLI installed separately.
Help describes the reference catalog so its layout and aliases can be checked.
Only version, selected global flags, default help and selected errors run here.
A known command without a handler exits 2. No provider, app, user plugin or
Bun fallback is invoked. See the [acceptance ledger](PORTS.md).

## Build and test

From this directory, use Bash, Python 3.10+, Clang 16+ as `clang` with C headers
and a linker, coreutils, curl and tar. The installer verifies the Linux release
archive of Blood 0.0.26 before extraction. For offline setup set `BLOOD_ARCHIVE`
to a local copy of that same tarball. Setup refuses to replace an existing
toolchain. Treat the pre-alpha compiler and fixtures as development-only.

```sh
./setup.sh
./test.sh
./dist/lando --help
./dist/lando version --json=platform,core
```

`./build.sh` configures and builds a release executable with a frozen lock.
The entire installed payload is `dist/`, including compiler runtime notices.
No additional search path, compiler, JavaScript runtime or catalog file is
needed to run it. The default version is `4.0.0-dev+native`. Set
`LANDO_CORE_VERSION` at build time for a source-matched comparison. The legacy
version field `bun` reports the repository's pinned **catalog generation** Bun
version from `.bun-version`. It cannot describe an executing Bun runtime here.

`./test.sh` runs the build, Blood lint and uncached release tests, a relocated
binary smoke test and a second build with a disposable command package. This
checks registration refusals, aliases, original argv, internal protocol routing
and exit status. For the [platform build driver](platform/README.md), run
`python3 native/configure.py` from the repository root before the frozen build
to generate the CLI stamp, catalog and router.

## Package boundaries

- `cli/` owns argv parsing, default alias resolution, routing, help and version.
  `support/` owns common output and machine envelopes. Import it with
  `Dep { name: "support", caps: [.Stdio] }`. Pass only encoded JSON as the payload
  to `support.envelope(command, ok, payload)`. It returns a string without a newline.
- Add `native/<name>/package.blood` using a lowercase Blood identifier for both
  directory and namespace. A package with no `commands.txt` is a library.
  For command handlers, put one canonical ID per line in that file, e.g.
  `app:start`. Aliases, duplicate registrations, `help` and `meta:version` are
  rejected. Use a library entry such as
  `pub fn run(args: Vec<str>) -> u8 needs { std.sys.Stdio }`.
  A handler receives original argv excluding the executable and owns output,
  option validation, consent and exit code. Never act on a help or preview
  request. See [the compiled fixture](test-routing.py).
- Internal `__internal:*` commands bypass all global parsing. Ordinary handlers
  run after selection validation and global help/version checks. Unsupported
  jq filters stop dispatch. Command-specific flag ownership, multiword
  normalization, app and user aliases must be solved before wiring actions
  with side effects. Prefer pure planning and explicit service effects.
- `workspace.blood` explicitly lists CLI, support, SDK and platform. The SDK
  shipping allowlist is empty. Platform process execution and the separate
  probe stay outside the CLI dependency graph. The CLI has Env and Stdio
  and grants support only Stdio.
- Integration reviews changes to the tracked workspace, package manifests
  and lock. Wiring a handler requires both an explicit CLI dependency with
  minimum capabilities and an owner in `configure.py`'s empty `write_routes`
  list. Adding `commands.txt` alone cannot register a command.
  Review any new grant, FFI, fetched source, license, archive
  or detached payload at integration. Pin external packages by immutable
  revision and content lock. No fetched package dependencies are needed yet.

## Reference comparisons

Use a clean disposable checkout at `48d4e918701ed311fcef13826167c09619fdc4f2`
with Bun 1.5.0. Run `bun run bootstrap` there. For these provider-free checks,
if only the helper cache is missing, continue with the repository's compile-only
stubs after installation and codegen succeed. Never distribute a stub build.

```sh
# In the reference checkout root
export LANDO_CORE_VERSION=4.0.0-dev+48d4e9187
stub=$(bun -e 'import {stubContainerHelperDir} from "./core/test/build/fixtures/container-helper-stubs.ts"; console.log(await stubContainerHelperDir())')
(cd core && LANDO_CONTAINER_HELPER_DIR="$stub" bun run build)
reference=$PWD/core/dist/lando
# Return to the native directory with these variables exported or in the same shell
./test.sh --baseline "$reference"
python3 measure.py --baseline "$reference" --samples 30
```

Use only trusted compiled binaries. The test harness creates private temporary
roots, passes a small environment allowlist and disables telemetry. It provides
no OS sandbox. Comparison checks status and both streams byte for byte.
The benchmark needs GNU readelf. It alternates launch order, checks every
sample, includes process startup and pipe I/O and leaves the OS page cache warm.
It counts files individually at gzip level 9, excluding system libraries, source
maps, filesystem allocation and archive metadata. No optional payloads ship here.

To refresh the checked-in default metadata, run `bun native/catalog.ts` from a
bootstrapped checkout containing both trees. Compare stdout with
`native/catalog.json` before replacing it. The generator reads default command
metadata and structured page rows. Blood handles lookup, layout, styling and
serialization at runtime. Re-run the differential suite on every refresh.
