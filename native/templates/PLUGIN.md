# Plugin template payloads

The native SDK v1 needs one compact JSON declaration for a command-only
starter. The author edits data. The host already formats responses
for its two argument modes. No package installation, compiler, SDK archive
or generated executable is needed in the project.

The pinned [command starter](starter/greeting.json) taken from
[the SDK fixture](../sdk/test/greeting.json) requires 164 bytes on the wire
or 165 bytes in a file ending in LF.

```json
{"api":1,"name":"greeting","capabilities":[],"commands":[{"id":"demo:about","summary":"Describe this example.","prefix":"Lando SDK","argument":"none","suffix":""}]}
```

The suite compiles an isolated SDK probe and checks the starter bytes through
`sdk.inspect` only. The original fixture also has a greeting that accepts one name. Both commands fit
in 262 bytes of source. For a native starter, preserve field order, strip
at most one final LF for the wire and use [sdk.inspect](../sdk/contract.blood)
on the actual bytes before publication. It enforces the 16 KiB limit,
empty capabilities, command count, ID, reserved names and response grammar.
Inspection leaves registration unchanged. Keep the default allowlist empty.
Only separately reviewed and compiled declarations may be enabled by host
policy. The [SDK guide](../sdk/README.md) explains collision checks and
registration.

## Compatibility

The reference `create plugin` produces an API 4 TypeScript project with a
local development kit. None of its eight variants maps directly to this
declaration. Even `bare` includes project scripts, tests and an entry point.
The other seven are service-type, provider, tooling-engine, template-engine,
route-filter, config-translator and recipe. A command starter needs an
explicit native identity. Do not redirect those variants, treat trust-list
inspection as a grant or load generated files as host code.

## Measurements

Measured on Linux x86-64 using the reference workspace packer and Bun 1.5.0.
The kit contained 12 packages. The numbers exclude filesystem allocation,
generated project files, host binary, runtime and distribution notices.

| Component | Bytes |
| --- | ---: |
| API 4 uncompressed payload, 5,276 files | 121,259,034 |
| API 4 compressed archive | 29,113,707–29,113,759 |
| API 4 compressed descriptor | 381 |
| API 4 total embedded assets | 29,114,088–29,114,140 |
| SDK v1 two-command fixture, including LF | 262 |
| SDK v1 two-command wire | 261 |
| SDK v1 literal-only projection, wire | 164 |

The table measures different capabilities. The actual installed binary
delta requires an integrated build. Reference kit identity was
`94a9009eae90dd9b5f6339de059d5ac63495fcbfdd6744d915a1d57bbf21fcea`.
The two runs differed by 52 compressed bytes with the same kit identity.

From this directory run `python3 -B measure_kit.py` for the SDK fixture alone.
For both measurements, supply a trusted, isolated reference checkout with
its dependencies and SDK declarations already prepared.

```sh
python3 -B measure_kit.py --reference "$workspace" --bun "$bun_executable"
```

The optional measurement calls the same `loadWorkspaceAuthoringKit` and
`packAuthoringKit` functions as `scripts/build-compiled-binary.ts` with
target `linux-x64`. It runs the reference build modules in a temporary
working directory with automatic dependency installation disabled. It
does not execute a generated plugin, modify the allowlist or install a kit.

## Pure receipt validation fixture

Run `python3 -B -m unittest -v test_manifest` in this directory with the
pinned Blood toolchain. The test builds [the validator](fixture/manifest/validate.blood)
in a disposable package with no capabilities. Only its test adapter has
Stdio. It does not import the optional SDK engine or install dependencies.

The template side calls `manifest.validate(input, plan, output)` using three
separate inputs. The contract follows the SDK local proposal fixture in
`lando-sdk-local-clocks-b4dec772d.txt` and the scaffold-demo identity in
`lando-quickjs-620a10abc.txt`.

- `input` is the host's canonical compact JSON in package, variant, cspace,
  description order. The optional final LF counts toward the 1,024-byte
  limit but is excluded from the SHA-256 digest. The package has at most
  96 ASCII bytes, namespace 32 and printable description 256. The fixture
  excludes double quotes and backslashes in descriptions.
- `plan` holds the independently retained answers digest, expected file
  digest and byte length. Never construct it from an SDK reply. The test
  adapter transports all three inputs together for synthetic cases only.
- `output` is one canonical SDK proposal line with a required LF and a
  fixture cap of 4,096 bytes. Require API 1, both compiled identity pins,
  the answers digest, the literal path `plugin.yaml`, exact inert content,
  byte length and file digest. The file's own final LF is included in its
  length and digest. All digests use lowercase SHA-256 hex.

Only a render receipt for an absent 0644 file can be returned. Its content
must also match the template-side projection of the expected API 4 manifest.
The literal entry path is inert. Templates retain all prompts, consent,
destination checks, transaction state and publication. No approval, new SDK
allowlist entry, plugin command or filesystem operation follows validation.

The test pins eleven receipt pairs from the compiled TypeScript CLI at
`75f8ba63` using bundled `create plugin plugin --dry-run --no-interactive
--format=json` with the four explicit answers. It constructs synthetic
proposal lines and checks all ordered cross-variant replays. Five variants
share the same file bytes for the base answers. The host must keep the
original plan and answers. A caller who controls all three inputs can
recompute every digest. Successful validation establishes consistency only.
The live SDK transport and arbitrary API 4 authoring remain untested.

### Synthetic supervisor

From `native/templates` run `python3 -B -m fixture.manifest.check` on Linux
x86-64 with Blood 0.0.26, system Python 3 and Bubblewrap. The opt-in test
builds a source-pinned verifier in a temporary workspace. It runs the fixed
synthetic producer and compiled verifier inside one disposable namespace
with read-only mounts, a fresh empty working directory and no project or
external network. Missing isolation fails the test.

Each invocation gets new anonymous pipes. The supervisor retains the eleven
answer sets and captured plan expectations separately from the pinned reply
table. It preserves the proposal line including its LF, checks the exact
verifier response, and exercises replay, framing, diagnostics, early close,
output limits and timeout. No file is published.

The producer can read the entire synthetic reply table. This fixture assumes
trusted children and permits identical replies to identical inputs. It does
not authenticate a sender or run an SDK host. A future integration needs a
reviewed public SDK revision, exact source pins and a separate build before
testing its fixed opt-in command with the same retained plans.

### Compiled empty SDK selection

From `native/templates` run `python3 -B -m fixture.manifest.check --sdk-disabled`.
This separate Linux x86-64 test compiles the pinned SDK source
`native/sdk/local/disabled.blood.in` at `94ccb0e906d7a5b7216be16d7e394540c191d9ea`
with the SDK's empty-selection package declaration and pinned Blood compiler.
Only the refusal binary is mounted alongside the supervisor and its runtime.
The synthetic producer, reply table and verifier are absent.

All eleven canonical requests with and without LF, empty input, an empty
object and a 1,025-byte input must yield exit 2, empty stdout and exactly
`SelectionRefused` plus LF on stderr. The binary can close stdin immediately
because selection precedes parsing. This checks the default refusal policy
only. The opt-in QuickJS path still requires the verified local archive
described in the [SDK prerequisites](../sdk/runtime/README.md).
