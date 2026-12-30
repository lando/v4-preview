# Historical SDK v1 proofs

These instructions describe the original standalone experiments, not the
installed plugin system. For new plugins use the [revision 3 guide](README.md).

Add `sdk` to the Blood 0.0.26 workspace and depend on
`Dep { name: "sdk", caps: [] }`. The library has no host services or FFI.
Only the disposable test program uses argv and stdio. The QuickJS prototype
established the greeting contract. Here a closed data format can express both
that greeting and literal replies, so the host needs no evaluator.

## Discovery and policy

* `sdk.builtins()` returns a fresh typed inventory in `core/build.config.ts`
  order. It covers 17 package identities, 15 command descriptors and 143 other
  IDs in 14 groups. This is opt-in discovery metadata. No handler, module,
  provider, service, subscriber, grant or MCP route is installed.
* `sdk.inspect(wire)` checks and returns a declaration or a typed `Refusal`.
  This operation has no registration side effects. Never infer trust from
  inspection, a command ID or an inventory entry.
* Call `sdk.register(enabled, occupied)` once after applying host policy.
  Supply approved, enabled package names and all occupied core commands and
  aliases. Use an empty enabled list until policy has resolved. Registration
  is atomic. Unknown names and collisions with the inventory, core or another
  enabled package fail. The only possible sources are declarations compiled
  into `approved.blood`. The default allowlist is empty. Limit host inputs to
  32 enabled names and 4,096 occupied IDs of at most 256 bytes each.
* `sdk.invoke(registry, id, args)` formats a typed `Response` or refuses the
  call. Pass arguments after the command ID. Use `std.json.encode(response)`
  for wire output. Keep the registry scoped to the policy snapshot and rebuild
  it when selection changes. Do not expose this API over MCP, map external
  trust grants to approved packages or treat `mcp_eligible` as authorization.
  The caller owns output, tagged error presentation, visibility and policy.

## Authoring and migration

A package is one compact JSON object with fields in the exact order below.
See [the complete two-command fixture](test/greeting.json). One trailing LF
in a source file is stripped by the packer. Wire bytes must equal the native
JSON re-encoding. Extra or duplicate fields are refused.

```json
{"api":1,"name":"sample","capabilities":[],"commands":[{"id":"sample:show","summary":"Show.","prefix":"Sample","argument":"none","suffix":""}]}
```

The wire limit is 16 KiB. Package names are lowercase ASCII tokens (first
character a letter, then letters, digits or hyphens) up to 64 bytes. Declare
1–16 unique commands. IDs use at least two colon-separated tokens, at most
96 bytes, subject to the SDK reserved namespaces. Summaries are nonblank
printable ASCII up to 512 bytes. Prefix and suffix each allow 256 printable
ASCII bytes. With `none`, supply a nonblank prefix and zero arguments. With
`name`, one argument of 1–32 ASCII letters is inserted between the literals.
There are no expressions, entry points or capabilities.

For a reviewed in-tree port, extract only an inert response, add its JSON
path explicitly to `APPROVED` in `pack.py`, run `python3 pack.py`, review the
generated diff and exercise the host with the selected name and with it
disabled. Retain the existing implementation for any workflow that needs
privileged behavior. API 4 modules, JS, user packages, hook execution,
network, filesystem, secrets, provider calls, arbitrary handlers, destructive
actions, aliases and runtime installation are outside this contract. None
of the 15 existing commands or 143 other IDs has been ported to execution
here. This package cannot substitute for the TypeScript plugin loader.

Run `python3 project.py` to refresh the inventory after reviewing the ship list,
package versions and plugin YAML. The SSH agent declares its two IDs in the
ship list and TypeScript module. The generator records those explicitly.
It checks matching package command tables where present. The inventory
does not reflect runtime-computed descriptors, platform eligibility, enabled
state, dependencies, defaults, lifecycle metadata or module composition.
The policy strings preserve the current command subset (`unspecified`,
`when-needed`, `acknowledge-yes`). Unspecified never grants consent.

## Verification and payload

Run `./check.sh` here on Linux x86-64 with Bash, readelf, Clang 19, CPython 3.12,
PyYAML 6.0.3 (test and projection only, wheel pinned in `requirements.txt`)
and the unpacked [Blood 0.0.26 archive](https://github.com/anomalyco/blood/releases/download/v0.0.26/blood-0.0.26-linux-x86_64.tar.gz)
on PATH. Verify archive SHA-256
`48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6`.
The script checks compiler and notice hashes, builds two disposable hosts,
compares exact status and streams with synthetic cases and the projected
catalog, and measures fresh process launches with warm filesystem caches.
The default host exercises the empty allowlist. The second substitutes
only the two fixed test packages. Neither host is a distribution target.

The probe size includes the statically embedded inventory and Blood runtime.
No separate JS engine, Bun, Python, YAML parser, plugin files or helper
binaries ship. Retain Blood's LICENSE (1,064 bytes), UNICODE-LICENSE.txt
(1,995) and THIRD-PARTY-NOTICES.md (27,891) once per distribution alongside
project notices. Account for the target system's dynamic libraries separately.
Probe sizes and Python subprocess times do not predict integrated CLI costs.
Other architectures, macOS and Windows remain untested and unsupported here.

## Read-only host command for plugin trust

The v1 inspection route implements **only** `plugin:trust list` and
`meta:plugin:trust list`. It reads a host-supplied snapshot of
`<userConfRoot>/plugin-trust.yml`. It preserves list order, duplicates, case
and authoring root spelling. It neither validates a grant for use nor loads
a plugin. It never registers anything from the document. The separate
declarative allowlist in `approved.blood` remains empty.

From the repository root, after putting the same pinned Blood and Clang on
PATH, run the SDK suite and the compiled differential test. Use a trusted
offline reference built per [the acceptance instructions](../acceptance/README.md)
from commit `48d4e918701ed311fcef13826167c09619fdc4f2`.

```sh
./native/sdk/check.sh
python3 -B native/sdk/compare.py --baseline "$reference"
```

The comparison builds a disposable `lando.main` with `--frozen --release`.
Only its test host reads stdin. It calls the SDK directly and commits one
`support.Response` through the same UI committer as the CLI. This exercises
the inspection contract separately from production argument routing.
For each case, the reference reads a synthetic file in a private config root.
The fixture adapter receives the same bytes over stdin. The comparison checks
exit code and both streams byte for byte and verifies the fixture store is
unchanged. Only the native side receives mutation attempts.

### Production adapter still required

The shipping CLI does not select this route. Its generated router expects
pure handlers. Keep stdin reserved for the caller in production.
A host adapter needs a read-only trust-store service tied to resolved platform
roots, with existing trust-file access and redaction policies. The SDK itself
continues to use `caps: []`.

1. After host policy permits inspection, call `sdk.register_inspection(1, args)`
   with original argv. Unsupported verbs, flags and API revisions fail before
   the store is needed. Do not forward grant or revoke actions to this route.
2. When `sdk.needs_snapshot(plan)` is true, read only the resolved trust file.
   Supply `TrustSnapshot.Absent` for a missing file, `.Document(text)` for valid
   UTF-8, and `.Unavailable` on read failure. For field discovery (`--json`)
   skip the read and supply `.Unavailable`.
3. Call `sdk.dispatch_inspection(plan, snapshot)`. If `output.envelope` is true,
   wrap the payload with `support.envelope(sdk.inspection_id(), output.status == 0,
   output.payload)`. Otherwise write the payload directly. Add one newline and
   return the status. Map typed `InspectionError` failures at the host boundary.

Text here means noninteractive plain output. JSON supports `-j`,
`--format=json`, field discovery and selected top-level projections. YAML
supports common names and paths with conservative scalar quoting. The reader
handles the writer's usual two-space block lists, JSON-compatible quoted
values, simple single quotes, a subset of plain scalars and empty lists.
It rejects unsupported syntax, control characters, duplicate sections and
oversized inputs. Limits are 64 KiB per document, 512 total entries, 4 KiB
per encoded value and 12 argv tokens of up to 256 bytes each.

Remaining differences include full YAML and quoting rules, interactive UI,
arbitrary flag combinations, full diagnostic context for invalid arguments
and malformed stores, redaction, and production filesystem access. Unavailable
and unsupported documents fail without a partial report. This display parser
must never be used to make authorization decisions.

## Bundled metadata v1

`sdk.register_metadata(1, .CompiledOnly, occupied)` returns an opaque
snapshot of compiled descriptors for platform-independent help and field
discovery. Pass occupied commands and aliases (up to 4,096 strings of 256
bytes each). Both compiled scopes reject bundled command collisions. The
static scope leaves both global list names free. It says nothing about
which plugins are installed, enabled or usable at runtime.

Only `.CompiledLinuxDefaults` also reserves `global:list` and
`meta:global:list` and permits the default service projection. The host
must independently establish a clean Linux x64 default Lando provider
context, including absence of saved global policy, authored inputs, external
sources and runtime overrides. Other runtime scopes fail registration.
Never expose scope selection to an end user or use discovery as authorization.

* `list_bundled(snapshot)` and `describe_bundled(snapshot, name)` return copies
  of package metadata. Use exact names such as `@lando/sql`.
  `contribution_owner(snapshot, kind, id)` requires a unique owner.
  `namespace_commands(snapshot, topic)` returns sorted command IDs.
* `describe_command(snapshot, id)` joins the command descriptor with its
  projected arguments, flags, output keys and streaming indicator. The
  projection is for help only and excludes executable parsers.
  `command_metadata(snapshot, argv)` renders plain `ID --help`, `ID -h`,
  `help ID` or the field list for `ID --json` and `--json ID`. Plain help
  also accepts `--renderer plain`, `--format text` and `--color never`
  before, between or after its words, up to eight tokens total. This
  standalone field-list API requires exactly two tokens.
* The CLI uses `bundled_page(snapshot, id)` for the shared UI text renderer
  and `bundled_help_json(snapshot, id, HelpBuild)` for JSON and YAML.
  Both require `.CompiledOnly`. The host supplies version, platform and
  architecture. Text sorts flags and structured output retains declaration
  order. Check the explicit defaults in `help_projection.blood` when
  refreshing descriptors. The implementation status stays `discovered`.
  The reference loads executable code before reporting `validated`.
  On a pipe, `ID --help` and `--help ID` render text for table and ndjson.
  The `help ID` command rejects both with exit 2.
  The shared CLI policy selects format, renderer and color before this
  adapter runs. It accepts up to 16 tokens, including leading or repeated
  help and repeated bare field-list flags. Requests such as `ID -j`,
  `ID --json=key`, selectors mixed with help, and passthrough are refused.
* `global_list(snapshot, argv)` projects the four default services and the
  Traefik diagnostics dependency. Summaries and dependencies are hand
  transcribed from the service descriptors. The ownership set must match
  the catalog. Only revision zero with declared capabilities is modeled.
  Both spellings of `global:list` support plain text, table, JSON and
  field listing. No policy reads, provider probes or service actions occur.

Write successful text with one final newline. Handle `DiscoveryError` at the
host boundary without echoing arbitrary input. The CLI calls this SDK for
bundled help and field discovery. The compiled metadata
route grants no execution rights and loads no independently installed code.
There is no standalone plugin list/describe/inspect verb in the reference.
The test-only `__internal:sdk` adapter exposes inventory and namespace
queries. A fixture dispatcher selects the command ID and passes unchanged
argv through the real generated router to a capability-free handler. The
fixture does not exercise the production CLI parser or its help selection.
Production integration must also account
for redaction, renderer negotiation, dynamic ownership and policy changes.
Interactive text help, other flag combinations,
external plugins, nondefault global resolution and other platforms are
unverified or unsupported.

### Offline verification

Use the trusted, already generated source and compiled reference from
[acceptance](../acceptance/README.md) at
`48d4e918701ed311fcef13826167c09619fdc4f2`. Run here with the tools above.

```sh
python3 -B command_inputs.py "$lab/source" --check
python3 -B compare_metadata.py --source "$lab/source" --baseline "$lab/reference/lando"
```

The first gate checks the pinned descriptor digest, owners, summaries,
destructive policies and MCP flags against the manifests. It recovers
result key order from nine schema declarations and checks the property
sets against generated schemas. Omit `--check` only to refresh the reviewed
`inputs.blood`. Neither generator evaluates TypeScript. The second gate
checks the pinned source digest and both executable hashes against the trusted
build receipt and repeats the projection check. It compiles a control and
a routed fixture host, checks 17 packages against the projection and 15
commands against compiled JSON help, then compares 78 identical argument
lists including 15 `help ID` queries for exact status and streams. It also
checks seven refusals. The binary delta measures the fixture adapter and
test routes only. The integrated build and help acceptance gate are separate.

After a normal root build, compare the actual shipping CLI on Linux x86-64.

```sh
python3 -B compare_bundled_cli.py "$lab/source" "$lab/reference/lando" ../dist/lando
```

This compares exact status and streams for 17 piped text and field forms
per command and six invalid duplicate controls. Nine structured forms
per command require a single implementation status difference and exact
remaining bytes. The format gate compares 30 direct text results and
30 indirect errors for table and ndjson plus nine precedence controls.
Eighteen native refusals and five diagnostic checks cover
unsupported requests and synthetic private values. It uses the existing pinned
reference receipt and disposable roots. Only metadata queries reach the
reference. The check excludes command execution and installed plugins.

### Invocation admission v1

`admit_invocation` compares a bounded current request with a host-verified
approval snapshot. The input is metadata: environment names, secret names and
host access atoms. It takes no value map and has no resolver or capabilities.
A project incarnation and plugin owner identity jointly bind the approval.
The host must verify both current identities and both trust decisions before
calling. Approval from a different identity contributes no scope.

| Result | Host action |
| --- | --- |
| `Preview(change)` | Report the scope changes. Skip consent writes and value resolution. |
| `Review(change)` | Review the additions through the host's consent flow. A decline ends the invocation. Reobserve and rerun admission after verified approval. |
| `Ready(grant)` | Keep the opaque grant on the host. Gate each individual lookup with `require_input_access` and the current verified identity. |

An equal scope or a reduction uses the matching approval without another
prompt. A reduction grants only the names currently requested. New names,
including a secret with the same spelling as an approved environment name,
require review. Host atoms compare exactly. A host policy adapter must
canonicalize each atom and represent reductions as subsets. Replace a
parameterized atom when its meaning changes. The SDK assigns no privilege
ordering to provider policies.

Scope changes contain names for an explicit review surface. General diagnostics
use the closed `AdmissionRefusal` tags, which carry no names or values. Bounds
are 128 access entries and 128 bytes per name. Environment names use portable
identifier syntax. Secrets and opaque host atom IDs allow ASCII alphanumerics,
underscore, dot and hyphen. Duplicate entries in one namespace are refused.

This SDK contract is available to native host adapters. The shipping CLI
has no adapter for this contract yet. Project pinning and freshness, trust
verification, durable consent, scoped flag placement, value lookup,
value lifetime and provider mapping are host integration responsibilities.
Never accept a plugin's requested scope as consent, or send the approval
snapshot or grant to the plugin. A positive return only covers the listed
access for this invocation. Re-admit if identity, trust or requested scope
changes. Keep resolver effects behind the gateway and do not use them to
prepare review or preview output.

### Installed metadata on the native CLI

On Linux, the exact pipe-oriented request `lando help --all --format=text`
can show discovered installed command IDs, package names, versions and source
scopes. The adapter requires distinct, ordinary-user-owned directories explicitly
selected by `LANDO_SYSTEM_PLUGIN_ROOT`, `LANDO_USER_DATA_ROOT` and
`LANDO_USER_CONF_ROOT`. It also requires telemetry opt-out (`0` or `false`), an empty
configuration scope and a current directory with an empty `.lando.stop` and
no competing app markers. Unknown Lando environment inputs leave ordinary help in charge.
The supported disable setting is a JSON string array in
`LANDO_CONFIG__DISABLE_PLUGINS`. A disabled bundled owner falls outside this
adapter's catalog policy.

The reader observes only `plugins/registry.json` and selected versioned
`package.json` files. The SDK validates the producer format and derives package
components without trusting registry paths for lookup. The host uses the
existing Linux pinned reader primitives, confirms distinct root identities and
rechecks observed identities and bytes through two passes. The checks protect
this display observation and make no atomic snapshot guarantee. Unsupported
registrations, unknown roots and inconsistent observations suppress installed
metadata and leave the existing help response intact. An observed missing registry contributes an empty scope.

User packages supersede matching system packages. The SDK reserves bundled
and built-in command IDs. Hidden commands are omitted and alias declarations
outside this limited catalog policy suppress installed metadata. The route displays only
validated identifier fields and fixed provenance labels. Command summaries,
package paths and module contents are outside the display contract.

This is a subset of the reference help catalog. App registry admission,
configured and default production roots, alternate result formats and private
command help text need separate integration. The result is discovered metadata
and carries no permission to execute or resolve values.

Run `python3 -B native/sdk/test-installed-catalog.py native/dist/lando /path/to/baseline/lando` with the
compiled CLI as an ordinary Linux user to verify the synthetic root cases.

#### Inspect the entry before approval

The native SDK diagnostic appears in `lando help plugin` and documents its
usage in `lando plugin:inspect --help`. It is separate from the frozen
TypeScript catalog.

`lando plugin:inspect COMMAND --format=json` returns the selected installed
winner and SHA-256 digests of its manifest and current `index.js` bytes. It uses
the same bounded, no-app registry policy as the installed help catalog. Only
a visible canonical command in a supported npm registration can be inspected.
The manifest must name the exact entry basename `index.js`. The reader opens
only that regular, same-user file under the pinned package directory and
limits it to 16 KiB of UTF-8. It checks the original manifest identity and
compares both pinned file observations around a second registry scan. An
entry that is missing, symlinked, oversized or concurrently replaced yields
a generic refusal without printing paths or source.

The JSON reports `manifestApi: 4` and `implementation: "discovered"`.
API 4 remains an inert registry format. Opt-in native execution requires a
strict package-level `"landoNativeSdk": {"api": 1, "capabilities": []}` field
and one visible canonical command. In an evaluator-enabled build, inspection
of such an entry also prints an `approvalChallenge`.

#### Run one confirmed native SDK v1 command

`lando plugin:run COMMAND --confirm=CHALLENGE --format=json` explicitly
authorizes one evaluation in a supervised child. It reselects the owner and
reobserves the manifest and entry before comparing the challenge. The
challenge binds scope, command, package, version, exact manifest and entry
digests, and filesystem identities. Same-byte inode replacement invalidates
it. The challenge is a deterministic digest confirmation. The same digest
can be submitted again while the observation still matches, and each
explicit invocation separately confirms its execution. It has no nonce or
replay-protection semantics and grants no independent authority. There is no durable consent, automatic activation or
`--trust-project` shortcut. The evaluator receives the agreed in-memory
bytes directly, with no file reopen.

SDK v1 accepts a strict UTF-8 JavaScript script. The VM evaluates it once
and requires a function as its completion value, then calls that function
once with no arguments. The only output
is a nonempty printable ASCII string up to 256 bytes in a JSON result.
The VM has no libc bindings, module loader, native guest callbacks, job
pump, filesystem, process, network or secret interface. Date and randomness
are excluded from this contract. The engine has an 8 MiB allocation limit,
256 KiB stack limit, 100,000-bytecode fuel, and cooperative 20 ms thread CPU
and 250 ms monotonic wall limits. A supervised Linux child runs the evaluator and the parent stops and reaps
it at a 500 ms monotonic deadline, including native work between guest polls.
An independent child timer terminates the worker at the same absolute deadline
if the parent cannot deliver its kill signal.
The child waits for the parent's pidfd before starting, closes all file
descriptors except its result socket, disables core dumps, and sets hard
128 MiB address-space and one-second CPU limits. The seccomp allowlist
permits anonymous non-executable memory operations, clock queries, exit,
and a bounded write to the result socket. Unsupported setup produces a
refusal before evaluation. The parent accepts one validated result frame.

The child re-executes the same CLI image through Linux procfs before guest
entry. It starts with an empty environment, a fresh address space and
`/` as its cwd. A dedicated early entry verifies the Unix socket's peer
credentials, the sender credentials on the packet and the parent's executable
identity. Source is sent as bounded bytes over the private socket. No program
or guest path comes from the packet. This trusts the local OS, loader and
same-user process environment. It is not a consent proof against a malicious
same-user launcher or a hostile-code isolation guarantee. Other platforms
retain default refusal pending equivalent process supervision and independent
security qualification.

An opt-in package can declare
`"landoNativeSdk": {"api": 1, "capabilities": [], "input": "public-text-v1"}`.
Give `--input=TEXT` to both inspection and execution, immediately before
`--format=json`. This restricts input to 1–64 ASCII letters, digits, spaces,
underscores and hyphens, with no leading hyphen. The exact value is bound to
the confirmation digest and passed to the guest as `{args: {value: TEXT}}`.
Only public data belongs in this argument. Output remains a bounded string
in the host's SDK v1 result envelope. Packages without an input profile
retain zero-argument execution. The upstream TypeScript command contract
additionally offers argv, flags, capability-granted stdio and structured
result schemas. This profile implements only one explicit public argument
and the string result, with no claim of API 4 execution parity.

Normal builds link a refusal stub. To build an opt-in Linux x86-64 product,
supply the prototype's exact pinned QuickJS archive to
`native/sdk/runtime/build-product.sh ARCHIVE NEW_OUTPUT_DIRECTORY`.
The script assembles the committed checkout privately, checks the archive
hash and license, applies the dispatch-fuel hook, links the static engine,
and includes the license and source pin in the output. It requires the
existing Blood toolchain, Clang and ar and uses no Bun runtime.


The worker boundary has a separate synthetic C harness:
`cc -O2 native/sdk/runtime/test-worker.c native/cli/raw_observation.c -o /tmp/test-sdk-worker`
then `/tmp/test-sdk-worker`. Run it unprivileged on Linux x86-64 before
qualifying an opt-in build. The harness is outside the CLI link.

#### Propose a static service

An input-bearing SDK v1 manifest can set
`"landoNativeSdk": {"api": 1, "capabilities": [], "input": "public-text-v1", "result": "static-service-v1"}`.
Inspect and run with the same public `--input=TEXT` through the confirmed
Linux x86-64 opt-in route. Inspection reports `resultProfile` and binds it,
the exact public argument and the observed manifest and entry bytes to the
challenge. The confirmation covers one invocation under that result profile.
The guest chooses its proposal at run time. The text supplied as `args.value`
can guide that choice. The result profile defaults to `text-v1` when omitted,
and may be explicitly set to `text-v1` for either existing text result path.

The guest returns a compact JSON string with fields in this order:
`{"name":"web","type":"static:nginx","port":80,"webroot":"public"}`.
Names start with a lowercase ASCII letter and contain at most 24 lowercase
ASCII letters, digits or hyphens. The supported types are `static:nginx`
and `static:caddy`, the port is an integer 1–65535, and the build-output
directory is one of `public`, `dist` and `_site`. The guest chooses these
fields. The host rejects extra fields and noncanonical JSON before running
the pure App planner with the bundled catalog. The result carries the
validated contribution alongside the resolved type, artifact and planned
port. Default limits and refusal apply. The runner accepts no image,
command, mount, route, environment or provider instructions from this
proposal. It neither reads the proposed build output nor installs or starts
a service.

The local test plugin's `hugo` argument proposes the stock recipe's static
Nginx frontend. Its alternate Caddy proposal exercises the same contract.
The Hugo builder, artifact installation steps and provider lifecycle sit
outside this projection. Discovery of app-local plugins remains metadata-only.
