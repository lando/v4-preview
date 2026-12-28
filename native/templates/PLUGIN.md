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
