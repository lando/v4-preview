# Native plugin contract, revision 2

## Decision

Use data first, then one synchronous JavaScript function in a fresh supervised
process. Do not import npm modules, run lifecycle scripts or load guest code
into the CLI. TypeScript authors can emit a self-contained JS expression;
neither a TS compiler nor a package manager ships in Lando.

| Model | Cost and author experience | Authority and portability |
| --- | --- | --- |
| Embedded QuickJS in a worker (chosen) | Static engine plus one re-exec on command use, no VM on discovery or planning. Familiar JS, ordinary tests for pure functions, bounded diagnostics rather than a live debugger. | No OS bindings, no module loader, host defines every input. Linux x64 already has seccomp, pidfd and process limits. Refuse execution elsewhere until equivalent supervision exists. |
| WASM component without WASI | New engine, bindings and component toolchain. Good fuel and memory model, but TS authors would usually ship a JS runtime too. Debugging spans two toolchains. | Explicit imports and portable memory isolation are attractive. Still need a process boundary and native-work time limits for each host. |
| Arbitrary executable over pipes | Small CLI, potentially large per-architecture downloads, interpreter startup and dependency drift. Best language choice and native debugging. | Pipes alone do not remove ambient access. The loader itself would require filesystem policy before the first instruction. Linux namespaces, a macOS sandbox and Windows restricted tokens / jobs all need separate qualification. |

The existing Linux worker re-execs the same binary with empty environment,
closed inherited descriptors and a single result socket. Keep the no-new-privileges
and syscall filters, 8 MiB VM heap, 256 KiB stack, 100,000 dispatches, 20 ms
cooperative CPU, 250 ms cooperative wall, 500 ms supervised wall, one-second
hard CPU and 128 MiB address-space limits. No weaker in-process fallback.
There is no claim of a qualified macOS or Windows worker. A job object alone
would limit resources, not access.

## What authors ship

`plugin.json` is UTF-8 JSON, at most 16 KiB. Unknown fields, duplicate keys,
duplicate IDs, unsupported APIs and nonempty capabilities are errors.

```json
{
  "api": 2, "name": "@garden/tools", "version": "1.0.0", "capabilities": [],
  "serviceTypes": [{"id":"garden","image":"nginx:alpine","port":80}],
  "commands": [{"id":"garden:greet","summary":"Greet a visitor."}],
  "entry": "index.js"
}
```

Service types declare image and optional TCP port defaults. No guest code
is needed. The planner owns overrides, topology, validation and lowering.
Command descriptors are inert. Only a package with commands has `entry`,
always `index.js` (UTF-8, at most 16 KiB). Its strict expression evaluates to
a function taking `{command, argv}` with public arguments only and returning
one nonempty printable ASCII string of at most 256 bytes. No host callbacks,
secret resolution, stdio, async jobs, arbitrary paths or environment. A
directory or a tar/tar.gz (including npm's `package/` wrapper) is transport,
not executable input. Only the two contract files constitute the plugin.

## Admission, not replay

Use **fresh same-process typed contributions**, not persistent execution
receipts. Select by package name across system, user and nearest app, later
scope replacing earlier before applying disables. Keep the original selection
slot as in `engine/src/plugins/manifest-selection.ts`. Reserve built-in owners
and tokens: external data must not replace privileged built-in implementations.
First command owner wins with a diagnostic; a duplicate service type is an
error. Never fall back through an untrusted or disabled winner.

Installation without `--trust` only registers data. The user store, never the
project, owns grants binding scope, registry location, package name, link
target if any, and SHA-256 over the exact manifest and entry bytes with
unambiguous framing. Recompute from a bounded no-follow snapshot on every
invocation. Changes to either file, location, capabilities or API require new
consent. A link is a user-owned reference, not a filesystem symlink to follow.
Removal drops the corresponding grant. A project may supply copies, not
arbitrary host links or grants. Before consent only inspect inert identifiers,
versions and digests. No code, service defaults, file requests or callbacks.
Neither `--trust-project`, a name wildcard, a serialized proposal, a challenge
nor the old `plugin-trust.yml` authoring-root list can authorize execution.

`ServiceTypeSource` projects only admitted defaults from the invocation's
selected snapshot into the planner. No JSON decoder for authority. A command
result is text, never a plan input. Rebuild the snapshot per plan; a future
plan cache must include the selection, consent and input facts or replan.
Approval for applying a plan, using a provider, reading project files or
exposing secrets remains a separate host decision. `plugin:test` explicitly
runs an author's local package once without saving trust or installing it.

## Demand and boundaries

Survey: `sdk/src/schema/plugin.ts`, `sdk/src/services/{plugins,features,app-features}.ts`,
the 17 `plugins/*/src/index.ts` registrations, `templates/plugin` and the
authoring, discovery, trust, link and test guides. The inventory in
`sdk/inventory.blood` counts descriptors, not implementations. Four packages
have command surfaces and one of those also supplies service types. **Zero
of 17 complete implementations are just data.** Do not count a declared
provider ID or an image default as the corresponding implementation.

| Bundled owners | Covered in this slice | Later, or intentionally host-only |
| --- | --- | --- |
| service-lando | Simple service defaults, command declaration and pure execution | Version catalogs, inherited features, file inputs, tooling, profile reads, Mailpit and app wiring need typed extensions. |
| github-actions, schedule, sql | Command shape, not their effects | Workflow inspection, schedule compilation, snapshot participants and database actions need scoped broker operations. |
| lando3, lando4, template-mustache | None | Pure translation and rendering can use bounded document inputs and typed results. Doctor findings need host-supplied facts. |
| notify-lando | None | Declarative event selectors and redacted payloads; notifications remain a host operation. |
| proxy-traefik, ssh-agent | None | Global service declarations and doctor checks later. Router publication and agent sockets stay host-owned. |
| provider-docker, provider-podman, provider-lando, file-sync-mutagen, ca-mkcert, secret-store-1password, renderer-lando | None | Intentionally native trusted adapters for daemon access, sync, signing, credentials and terminal ownership. Never grant these by accepting a descriptor. |

Other author needs: literal config defaults, recipes, template files and
tooling argv can be data, but require the owning merger, scaffold and tooling
policies before admission. Dynamic app/service features need typed draft
operations with explicit input facts, not arbitrary document replacement.
The old scaffold's provider and template-engine variants are not evidence
that a guest should get host authority. Unsupported kinds fail at decode.
