# Lando native CLI

Development build for Linux x86-64. Keep your working CLI installed separately.
Help describes the reference catalog so its layout and aliases can be checked.
Implemented paths include version, selected global flags and errors, static
text help, JSON and YAML help for version, typo suggestions, shell completion
scripts and the internal completion protocol. Selected authored config and bundled metadata commands
are available below.
Help includes entries for operations that still have no implementation.
A known command without a handler exits 2. No provider, app, user plugin or
Bun fallback is invoked. See the [acceptance ledger](PORTS.md).

## Build and test

From this directory, use Bash, Python 3.10+, Clang 16+ as `clang` with C headers
and a linker, coreutils, curl and tar. The installer verifies the Linux release
archive of Blood 0.0.26 before extraction. Setup also verifies the locked YAML
dependency using Git and Blood's package cache. For offline setup prepopulate
the cache and set `BLOOD_ARCHIVE` to a local copy of that same tarball. Setup refuses to replace an existing
toolchain. Treat the pre-alpha compiler and fixtures as development-only.

```sh
./setup.sh
./test.sh
./dist/lando --help
./dist/lando version --json=platform,core
./dist/lando completion bash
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
to generate the CLI stamp, catalog, router and config member. For existing
0.0.26 installs run `python3 configure.py && .local/blood/blood pkg fetch`
from this directory once to populate the YAML cache. Verify that the tracked
lock is unchanged.

## Read-only config and bundled metadata

```sh
./dist/lando help version --format=json
./dist/lando app:config --format=yaml
./dist/lando app:config:lint --format=json
./dist/lando app:config --source raw --format=json
./dist/lando app:config --source merged --path services.web.type --format=yaml
./dist/lando app:config get 'x-list[0]' --source merged -j
./dist/lando app:config:validate -j
./dist/lando recipes -j
./dist/lando recipes:describe hugo --json=id,title,description,version
./dist/lando templates:describe redis -j
```

The config reader walks upward for an app, requires a canonical YAML file,
and checks each bounded layer before selection. It supports a conservative
ASCII subset of name, services, tooling and extension fields. It refuses
unsupported source forms, sensitive contexts, environment maps, dynamic
expressions, directives and any layer changed by the UI redactor. A refusal
exits 2. Explicit raw and merged views show authored inputs. Default and
`--source resolved` views require a conclusive strict decode of literal
name, services and tooling fields. Only simple Node 22 and PostgreSQL
type records and commands targeting those services are supported. The
resolved YAML view emits the document directly. The missing-app diagnostic
requires an observed regular `.lando.stop` boundary. No plan, jq, app
mutation or trust override is implemented.

JSON lint has a narrower scope. It accepts one canonical YAML layer with
only optional README.md and LICENSE siblings. Use a disposable, isolated
environment such as [the test fixture](fixtures.py). All four explicit
installation roots must be absent leaves under canonical, existing
directories. The telemetry opt-out must be `0` or `false`. The CLI refuses
all environment names outside the closed list in [lint_host.blood](cli/lint_host.blood),
including proxy settings, plugin overrides, aliases and unknown options.
Most interactive shell environments therefore refuse effective lint.
This profile assumes a stable filesystem during the call.
Supported records include a named empty app and selected static Node 22,
PostgreSQL and Adminer configurations. The adapter checks references and
rejects ambiguous database selection before returning a valid result. Only
an unquoted boolean spelling error has a projected violation and skipped
stage. Other diagnostics and inconclusive contexts exit 2. No provider,
installed plugin or full application planner runs.

Validation uses the published strict config decoder. Success requires a
decoded root, no issues, and a complete report. Inconclusive or truncated
results and unrecognized diagnostics refuse. Error rendering is partial.
Validation grants no permission to execute a plan.

The static catalogs list bundled recipes, expose selected fields of recipe
descriptions and describe the eight bundled templates. A full recipe preview,
directory conflict or readiness assessment, remote or local template lookup,
creation and publication remain unavailable. Regeneration requires a trusted
bootstrapped reference checkout for `python3 recipe_catalog.py CHECKOUT` and
PyYAML 6 for `python3 template_catalog.py` (review stdout against
`template_metadata.json`). Normal builds consume only the checked-in data.

The SDK dependency has no capabilities. For 15 compiled plugin commands,
redirected plain `help ID`, `ID --help` and `ID -h` read static documentation.
Exact `ID --json` lists result keys. Neither form establishes installation,
enablement or trust. Command execution, global service defaults, styled
plugin help and structured plugin help remain unavailable.

## Read-only diagnostics

Use `lando experimental:config:fold DIRECTORY [--no-local-overrides] [-j]`
with a disposable YAML fixture. This explicit path folds authored layers and
normalizes assignments. Only counts and source coordinates for six fixed
sections are returned. It excludes user keys, values, paths and parser
exception text. There is no schema validation, script execution, include
acquisition, app selection, trust decision or provider action. This diagnostic
is outside the reference command set. Do not use it to authorize operations.

Tab completion falls back to static suggestions. Without a complete trusted
host observation, app indexes are unproven. The CLI neither accepts an
observation from argv nor rebuilds indexes or registers cached commands.
The CLI reserves `__internal:complete` at argv[0] for discovery's own stream.
It never treats the remainder of that protocol as global flags.

## Package boundaries

- `cli/` owns argv, static aliases, routing, version, completion and help.
  It resolves UI selections in order. Regular commands return one
  `support.Response` and the CLI commits it through one UI committer.
  `Dep { name: "support", caps: [] }` supplies pure response helpers.
  Validate, project and redact values before serialization.
- For a new package use a lowercase Blood identifier for its directory and
  namespace. Pure handlers expose
  `pub fn run(args: Vec<str>) -> support.Response` and receive original argv
  without the executable. Declare one canonical ID per line in `commands.txt`.
  Aliases, duplicate registrations and reserved routes are rejected.
  See [the compiled fixture](test-routing.py).
- Internal commands bypass global parsing. Ordinary handlers run after
  selection validation and global help/version checks. Unsupported jq filters
  stop dispatch. Multiword command ownership, consent, passthrough and app
  aliases remain open before handlers with side effects can be added.
- Lint alone collects environment names with the single FFI symbol
  `lando_environment_names_v1`. The [name reader](cli/names.c) is a verbatim
  copy of `native/discovery/host/names.c` at `1463c0df`, for use until the
  discovery host and CLI share one link target. It stops at each equals sign
  and refuses partial buffers. The CLI reads only the required roots and
  telemetry setting for this check. An unavailable host observation refuses
  lint. No platform without the name reader gains a fallback.
- The CLI grants UI Env and Stdio, and discovery and config Fs, Env and
  Stdio. Blood requires each dependency's declared set including the standalone
  config entry's Env and Stdio. The fold adapter uses only Fs. Blood refuses
  a second toolchain pin in a workspace member. Configuration stages the
  packages as siblings in `.local/config` and `.local/discovery` so the
  declared `../config` dependency resolves. Only the redundant config pin
  is removed after checking the pin and matching YAML lock. The product
  builds `lando.main`. Discovery's standalone test entry stays unreachable.
  If a file was retired upstream, inspect and move the old generated directory
  aside before rebuilding. Staging refuses unknown entries and symlinks.
  SDK and platform remain workspace members outside the CLI dependency graph.
  The SDK shipping allowlist is empty. No process, network or FFI grant.
- Integration reviews changes to the tracked workspace, package manifests
  and lock. Wiring a handler requires both an explicit CLI dependency with
  minimum capabilities and an owner in `configure.py`'s empty `write_routes`
  list. Adding `commands.txt` alone cannot register a command.
  Review any new grant, FFI, fetched source, license, archive
  or detached payload at integration. Pin external packages by immutable
  revision and content lock. The sole fetched dependency is Blood YAML at the compiler source revision.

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
