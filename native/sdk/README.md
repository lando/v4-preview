# Native SDK v1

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
