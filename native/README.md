# Lando native CLI

Development build for Linux x86-64. Keep your working CLI installed separately.
Help describes the reference catalog so its layout and aliases can be checked.
Implemented paths include version, selected global flags and errors, static
text help, JSON and YAML help for version, typo suggestions, shell completion
scripts and the internal completion protocol. Selected authored config and bundled metadata commands
are available below.
Help includes entries for operations that still have no implementation.
`start`, `stop`, `restart`, `destroy`, `info`, `exec` and `list` work on the
Lando-managed engine that the complete CLI set up. An option they do not carry
out exits 2 and names itself. The start warns about the parts it leaves out.
A known command without a handler exits 2. No user plugin or Bun fallback is
invoked. See the [acceptance ledger](PORTS.md).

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
to generate the CLI stamp, catalog, router and staged members. For existing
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
./dist/lando recipes --preview -j
./dist/lando recipes:describe hugo --preview -j
./dist/lando recipes:describe laravel --preview --format=yaml
./dist/lando recipes:describe node-ts --preview --empty-environment -j
./dist/lando recipes:describe node-ts --preview --node-version=24 --node-log-level=info -j
./dist/lando templates:describe redis -j
```

The config reader walks upward for an app, requires a canonical YAML file,
and checks each bounded layer before selection. It supports a conservative
ASCII subset of name, services, tooling and extension fields. It refuses
unsupported source forms, sensitive contexts, environment output, dynamic
expressions, directives and any layer changed by the UI redactor. A refusal
exits 2. Explicit raw and merged views show authored inputs. Default and
`--source resolved` views require a conclusive strict decode of literal
name, services and tooling fields. Only simple Node 22 and PostgreSQL
type records and commands targeting those services are supported. The
resolved YAML view emits the document directly. The missing-app diagnostic
requires an observed regular `.lando.stop` boundary. No plan, jq, app
mutation or trust override is implemented.

Raw and merged selectors distinguish a present null from a missing field.
An unknown selector exits 2. A single canonical layer may contain unrelated
service environment labels when selecting outside services and name. This
exception accepts only literal slugs under APP_ENV or single-digit keys.
Selecting an environment value, its parent service or the whole document
still refuses. No environment values are registered for output.

JSON lint has a narrower scope. It accepts one canonical YAML layer with
only optional README.md and LICENSE siblings. Use a disposable, isolated
environment such as [the test fixture](fixtures.py). All four explicit
installation roots must have canonical, existing parents. Data and system
plugin roots must be absent. Config and cache may also be real, empty
directories. The lint host check accepts the names `TERM`, `PWD` and `USER`
without reading their values. The telemetry opt-out must be `0` or `false`. The CLI refuses
all environment names outside the closed list in [lint_host.blood](cli/lint_host.blood),
including proxy settings, plugin overrides, aliases and unknown options.
Most interactive shell environments therefore refuse effective lint.
This profile assumes a stable filesystem during the call.
Supported records include a named empty app and selected static Node 22,
PostgreSQL and Adminer configurations. The adapter checks references and
rejects ambiguous database selection before returning a valid result. A single
static image service can also use a simple absolute `working_dir`. Located
findings cover one unquoted boolean spelling error, removed `workingDirectory`
or `dockerfileInline` keys, an empty build, conflicting Dockerfile fields and
a limited vocabulary of public build-key mistakes. The network checks
are described in [the app guide](app/README.md).

Environment lint reports only errors for a single static image service. It
recognizes bare or nameless list entries, reserved map keys, null values and
keys containing a trailing equals sign. A matching tooling error can accompany
the last case. The public example names are `FOO`, `BAR`, `EXAMPLE` and `TOOL`.
Repairs show literal syntax without looking up variables or printing values.
Other diagnostics and inconclusive contexts exit 2. No provider, installed
plugin or full application planner runs.

Run `python3 -B test-lint-guides.py SOURCE REFERENCE` after building, using
the bootstrapped reference checkout and compiled CLI from the acceptance
setup. This separate Linux check reads six image and five environment
scenarios from the config-lint guide AST, including all 22 regex assertions
across 12 invocations. It adds no cases to the main gate.

Validation uses the published strict config decoder. Success requires a
decoded root, no issues, and a complete report. Inconclusive or truncated
results and unrecognized diagnostics refuse. Error rendering is partial.
Single-layer JSON validation uses the pure canonical projection. The
caller supplies the approved canonical file path and a fixed public name
list (`app`, `demo`). The older service type diagnostic is limited to
`web` and `app`. Unsupported ranges exit 2 without printing the submitted
range. Validation grants no permission to execute a plan.

Run `python3 -B test-projection.py --baseline /absolute/path/to/lando`
to exercise the supplemental config matrix. Repeat `--candidate PATH` to
compare multiple builds against each reference run in the same fixture.
These cases are separate from the official acceptance totals.

`config describe [KEY]` and `meta:config describe [KEY]` provide public
installation schema metadata without acquiring installation settings.
The compiled catalog covers the 93 named paths advertised by the pinned
reference, including groups such as `router` and leaves such as
`router.httpPort`. Omit the key for the public `config.yml` schema and its 32
top-level keys. A group lists its children. Arbitrary map entries,
projections and `--path` remain unsupported.
Use redirected text or table output, or append `-j`, `--format=json` or
`--format=yaml`. Defaults describe the schema. The handler never reads
the current value of a key. The existing CLI still selects its UI policy.
The short spelling assumes stock aliases. Use `meta:config` when alias policy
may vary. This handler cannot establish installation-specific ownership.

Root lookups, raw and resolved installation views and validation remain
unsupported. A future host adapter must establish a context independently
of path spelling. It needs explicit authority to expose each public root,
a consistent no-follow observation of root identity and settings absence
or validated settings, and an unambiguous snapshot of applicable overrides,
defaults and their precedence. A collision diagnostic requires the actual
effective port pair and attributed source. Neither directory emptiness nor
a conventional name proves ownership. Lint, recipes and shellenv retain
their existing host checks, including refusal of existing data/plugin roots.

After building, run `python3 -B test-config-description.py SOURCE REFERENCE`
with the pinned checkout and compiled reference. The test-only guide probe
counts schema descriptions separately from the four refused host scenarios.
Append `--exhaustive` to walk the reference binary’s child keys and compare
the root and every named description in text, table, JSON and YAML. To regenerate
`cli/installation_schema.blood`, run `bun - < /absolute/path/to/native/installation-schema.ts`
from a clean, bootstrapped checkout of `48d4e918701ed311fcef13826167c09619fdc4f2`
and review stdout against the checked-in catalog. The native build and CLI
use only the generated Blood data.

The static catalogs list bundled recipes, expose selected fields of recipe
descriptions and describe the eight bundled templates. Remote or local
template lookup, creation and publication remain unavailable. Regeneration requires a trusted
bootstrapped reference checkout for `python3 recipe_catalog.py CHECKOUT` and
PyYAML 6 for `python3 template_catalog.py` (review stdout against
`template_metadata.json`). Normal builds consume only the checked-in data.

For a bundled description, use `templates:describe hugo --json` to list
schema fields, `-j` for the full JSON envelope or `--format=yaml` for YAML.
For example, `templates:describe hugo --json=template.title,source.kind`
preserves the requested order. Optional top-level fields absent from the
description are omitted. Select whole arrays or objects, or use dotted
object paths. Array indexing, unknown paths, more than 64 selectors or
selectors longer than 64 bytes return a generic refusal. This keeps unknown
input out of diagnostics. The helper expects an entirely public result.
Run `python3 -B test-template-fields.py dist/lando REFERENCE_BINARY` on Linux
with Python 3.11+ for compiled comparisons and synthetic refusal checks.

On a terminal, the default renderer shows bundled template descriptions in
a panel sized to stdout. Pipes retain plain text even with forced color.
The reference can style forced-color pipes. JSON and YAML bypass panel layout.
When color resolves to never (including ordinary `NO_COLOR` and `TERM=dumb`
sessions), panels and error footers omit all ANSI styling. The reference
retains dim and reset sequences in these modes. On Linux with Python 3.11+
run `python3 test-template-panel.py dist/lando REFERENCE_BINARY` from this
directory for byte comparisons and visible-text checks under opt-out.

### Describe a stock recipe

In the isolated lint profile above, `recipes:describe ID -j` and redirected
plain text support default answers for all 28 bundled recipes. The pinned
descriptions preserve service expressions as literal Landofile text. A ready
description means the default files can be prepared for this directory.
Runtime graph inspection via `--preview` has separate requirements below.
The working directory needs a safe ASCII basename, a regular `.lando.stop`
in its parent and no Landofile layers in that parent. Only stock scaffold
destinations and an empty regular `.lando.yml` may be present at the top
level. The latter reports a conflict. One existing scaffold destination
skips the entire scaffold. Link traversal, other project inputs, additional
options and ambiguous names refuse.

Readiness describes initialization with default answers only. The CLI
does not read project file contents, write files or authorize execution.
It recomputes the output sizes and SHA-256 digests for generated content.
The trusted generator uses the pinned source's preparation APIs with two
distinct app names. Regenerate with
`python3 recipe_defaults.py CHECKOUT > recipe_defaults.json`, review
the templates and metadata together, then update their pins in the generator.

### Inspect bundled defaults

`--preview` is a native-only extension for JSON and YAML. The list reports
all 28 recipes. Each description contains immutable metadata and an inspection
status. The scope is `bundled-defaults`. The envelope's `ok` means the CLI
reported the inspection result. Check the outer `result.status` before
using the service view.

| Status | Description exit | Meaning |
|---|---:|---|
| conclusive | 0 | The stock service graph resolves from bundled defaults alone. |
| preview | 2 | The graph needs additional inputs or uses supplied synthetic Node facts. |
| refused | 2 | No graph is available. Requirements identify missing observations. |

For Node TS, explicitly assume both variables absent with
`--empty-environment` or specify a supported Node major or `lts` together
with a log level (`debug`, `info`, `warn`, `error`). The CLI never looks up
these observations. A nested `preview.conclusive` describes the service graph
under the supplied assumptions only. No status establishes project readiness,
permission to execute or a provider connection. Ordinary descriptions still
refuse requests for runtime fields. Bare `--json` lists the reference schema.

### Compiled plugin metadata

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
- The staged app library has zero capabilities. Configuration checks the
  standalone manifest and excludes its stdin inspector and Stdio grant.
  The staged input adapter imports the pure config package with an empty
  grant. The CLI uses only bundled recipe metadata and service projections.
- The CLI grants UI Env and Stdio, and discovery and configcli Fs, Env
  and Stdio. The SDK and config parser receive empty grants. Authored views
  and discovery pass captured bytes to the pure config API. Only the
  diagnostic fold delegates directory acquisition to configcli.
  Configuration stages `.local/config`, `.local/configcli` and
  `.local/discovery` as siblings so the declared `../config` dependency
  resolves. The workspace supplies the Blood pin after checking the
  standalone config pin and matching YAML lock. The product builds
  `lando.main`. Standalone test entries stay unreachable. If a file was
  retired upstream, inspect and move the old generated directory aside before
  rebuilding. Staging refuses unknown entries and symlinks.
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

### Static scripting and completion guide checks

Run `python3 -B test-static-guides.py --baseline /absolute/path/to/lando`
on Linux with the same version stamp for both executables. Optionally pass
`--candidate PATH` to select another native build. The runner pins the
two MDX files and reads eight named scenarios, including hidden steps and
repeat invocations. It compares exit status, stdout and stderr from the
same temporary installation directory. It never executes emitted snippets.

JSON help for the stock `exec`, `logs`, `bun` and `version` names describes
the reference CLI. This does not enable process execution. Root JSON help
still refuses because it requires plugin and project observations. The
NDJSON log diagnostic covers one unknown long flag before log collection.
No log streaming or jq evaluation runs.

For `version` and `meta:version`, bare `--json` conflicts with `--jq`
before the format compatibility check. Both conflicts exit 2. NDJSON
carries one result frame. Other conflict diagnostics use JSON. Requests
that need to evaluate a filter remain unavailable. Format conflicts echo
only core, bun or platform keys. Ordinary unknown-key diagnostics also
permit the public examples `foo`, `foo.bar`, `unknown` and
`not-a-real-key`. Other unknown version keys refuse because the reference
includes the full field list in errors. Selection failures with nonempty
diagnostic values and JSON list, field or filter requests also refuse to
avoid exposing invalid flag or environment values.

`shellenv --shell=NAME --format=json` requires Linux, the same restricted
host profile as static lint, an explicit absent data root, and a readable
`/proc/self/exe`. Paths must be normalized absolute paths containing only
ASCII letters, digits, dots, slashes, underscores and hyphens. Existing
installations, broader environments, implicit shells and plain text output
refuse. No install record is read, created or adopted.

To refresh the inert descriptors and snippets from a bootstrapped reference
checkout, run `bun - < /path/to/native/static-output.ts` from that checkout's
root and review stdout against `native/cli/static_output.blood`. The generator
uses the reference schema and shell renderers with disposable paths. The
native build consumes only checked-in Blood source.

### Plugin help and host observations

The shipping entry supplies no installed observation. Direct machine help
for unresolved namespaced commands now returns an explicit native refusal
without echoing the name. Static listings and completion still omit installed
entries. The 15 compiled commands additionally accept plain help with
`--format=text`, `--renderer=plain` and `--color=never` in redirected output.
Metadata grants no execution rights.

An embedding host can call `bind_help` once for the current invocation and
pass a successful opaque result to the dispatcher. Failure must refuse the
request. The host must independently establish the app identity, default
spelling policy with no tooling or custom aliases, complete system, user
and app observations, effective disables and the reviewed public display
pins described in [the SDK contract](sdk/installed/help/AUTHORED.md).
This path accepts one visible canonical winner without aliases. It does
not resolve runtime inputs, register routes or publish a cache. The
actual production acquisition and independent pin store are still missing.
The synthetic disk reader has a fixed private root and cannot serve this
purpose. Discovery must retain ownership of spelling and completion.

After a normal build, run `python3 -B test-installed-help.py CAPTURE` on
Linux x64 with a trusted existing acceptance directory containing the
pinned compiled reference report and streams. The test embeds synthetic
observations in a disposable build and exercises the root dispatcher.
It writes no registries and never starts the reference plugin loader.
The reported JSON comparisons require the native status `discovered`
and the reference status `validated` before comparing the remaining bytes.

### Reviewing an installed help change

A host must resolve spelling policy and collect all three scopes again for
each request. An external reviewer must compare the complete ordered sources,
occupied spellings (including compiled IDs), disables and winning provenance
against the prior decision. Even an unrelated addition invalidates the old
observation. Review the exact owner, manifest, page bytes and public text
before issuing a separate immutable record for the new observation. Never
copy a digest from current discovery into an approval. Missing review or a
changed winner requires refusal. No production review store is connected.

The disposable `test-installed-help.py` host starts with an app page, adds
a user command and tests fixed decisions for two configurations. With both
commands visible the SDK can inspect the reviewed page, but the CLI still
refuses all multirow bindings. With the unrelated package disabled a separate
decision permits the original listing and help. Changing occupied spellings,
substituting another owner or moving the same package to a higher scope
cannot reuse the earlier decision. No plugin code or registry I/O is involved.

## Bundled Hugo files on Linux

From an owned project parent, use
`lando create hugo my-site --yes --format=json --dry-run` to preview or omit
`--dry-run` to publish. The destination must be one missing child folder.
The parent must grant its owner full access and deny writes by group and
other users. The physical path is checked through directory descriptors.
Existing directories and links refuse. The seven files come from the pinned
bundled declaration and publish with a no-replacement directory rename.

Run `lando init my-site --recipe hugo --yes --format=json` from the same
parent, or use `init .` inside the site. An explicit `--name` must match
the directory basename, a lowercase ASCII slug. Init requires all seven
original starter files and no additional entries. This check establishes the
current file state. The command publishes only `.lando.yml` from the pinned
declarative Hugo recipe and reports the seven scaffold skips. Hugo
installation instructions remain inert in the Landofile.
Both commands support their `apps:` aliases, `-y`, and JSON selection via
`--format=json`, `--format json` or `-j`.

Init requires a Linux filesystem supporting anonymous files and atomic
no-replacement links. Its directory lock coordinates native initializers.
Existing Landofiles, including `.lando.ts`, refuse. If a conflict or sync
failure is observed after the link, the command reports uncertain settlement
and leaves the visible file alone. This route does not use the TypeScript
managed-file journal. Avoid concurrent edits, including other init tools.
Custom sites, other recipes and provider startup are outside this slice.

Run `python3 -B native/test-create-hugo.py` from the repository after building.
When updating the bundled catalog, compare the output of
`python3 -B native/templates/embed.py` with
`native/templates/root-catalog.blood.in`. The snapshot lets the native
build use the reviewed asset data without the TypeScript checkout or PyYAML.
The root gate places fixtures explicitly in `/tmp` on Linux. Other platforms
report the fixture as skipped and use the publisher's refusal stub.

## Empty recipe initialization on Linux

From an empty, owned current directory, run
`lando init . --recipe=empty --name=shop --yes --format=json`.
An explicit name must be a lowercase ASCII slug that the pinned recipe can
render as a plain YAML scalar. With an already eligible directory basename,
`lando init --recipe=empty --yes --format=json` derives the name. When using
`--name`, keep the explicit dot to distinguish the name from a destination.

The command publishes one new `.lando.yml` from the pinned empty recipe.
A present `.lando.yml` or `.lando.ts` returns a conflict. Other entries,
foreign layers, unsafe permissions and protected paths refuse before
publication. The same atomic, anonymous-file publisher used by Hugo checks
the empty inventory before linking and the singleton Landofile inventory
at settlement. Its lock coordinates native initializers. An uncertain
post-link result leaves the visible file for inspection. The route has no
managed-file journal and does not run a provider or recipe code.

The same one-file initialization is available for `toolbox`, `fastapi`,
`jekyll`, and `node-ts`. Use an empty, owned current directory, `--yes`,
and JSON output. The CLI writes the pinned bundled Landofile with its
original expressions and service declarations. Initialization leaves service
startup and project-specific application files to subsequent steps.

`lando create drupal-module my-module --yes --format=json` publishes one
bundled `.info.yml` file in a new child directory of an owned parent. Add
`--dry-run` to preview it. The default machine name is `my_module`. Override
it with `--project=custom_machine`. This Linux publisher requires a missing
child directory, including for preview, and existing-project `--add` is
unavailable.

`python3 -B native/test-stock-publication.py --native` runs the Linux fixture
tests after the release build. Its optional compiled comparison runs in the
private template oracle supervisor with the pinned executable and compares
stdout, receipts, file bytes and modes at the same synthetic paths.
