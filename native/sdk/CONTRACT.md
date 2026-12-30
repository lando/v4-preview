# Native plugin contract, revision 3

## Decision

`x-lando-plugins` selects registered package names after Landofile layer
resolution. Selection grants no authority. The same `landofile.load` and
`sdk_planning.plan_project` path feeds `plugin:plan`, JSON start dry runs,
and live activation through `ops.Request.planned`. Raw field
claims and type references are checked before guest code.
Authored fields win, then the type defaults, its requested features in order,
then matching app defaults. Environment keys and dependency names fill gaps;
duplicate tooling within a service and conflicting listeners are errors.
The SDK passes owned `Family` records and load-scoped facts to
`planner.resolve_with_families`. The resolver fills the same `ServiceDraft`
as bundled families, recording every selected service feature in request order.
Only the planner orders built-in features and decides routes, publication,
tooling precedence, secrets and admission. JSON previews describe desired
state. `info` observes the app. Neither authorizes service execution.

Use data first, then one synchronous JavaScript function in a fresh supervised
process. Do not import npm modules, run lifecycle scripts or load guest code
into the CLI. TypeScript authors can emit a self-contained JS expression;
neither a TS compiler nor a package manager ships in Lando.

| Model | Cost and author experience | Authority and portability |
| --- | --- | --- |
| Embedded QuickJS in a worker (chosen) | Static engine plus one re-exec per command or worker resolver. Discovery and declarative planning use no VM. | No OS bindings or module loader. Linux x64 has seccomp, pidfd and process limits. Refuse execution elsewhere until equivalent supervision exists. |
| WASM component without WASI | New engine, bindings and component toolchain. Good fuel and memory model, but TS authors would usually ship a JS runtime too. Debugging spans two toolchains. | Explicit imports and portable memory isolation are attractive. Still need a process boundary and native-work time limits for each host. |
| Arbitrary executable over pipes | Small CLI, potentially large per-architecture downloads, interpreter startup and dependency drift. Best language choice and native debugging. | Pipes alone do not remove ambient access. The loader itself would require filesystem policy before the first instruction. Linux namespaces, a macOS sandbox and Windows restricted tokens / jobs all need separate qualification. |

The existing Linux worker re-execs the same binary with empty environment,
closed inherited descriptors and a single result socket. Keep the no-new-privileges
and syscall filters, 8 MiB VM heap, 256 KiB stack, 100,000 dispatches, 20 ms
cooperative CPU, 250 ms cooperative wall, 500 ms supervised wall, one-second
hard CPU and 128 MiB address-space limits. No weaker in-process fallback.
The host budgets one command or plan across all packages: 16 workers,
32 broker effects, 512 KiB for source, input, output and reserved reads
and captures combined, and two seconds of SDK time. Native approval waits,
lock acquisition, preparation and apply don't consume or reset the remaining
allowance. Grant rechecks and post-start actions do count. Check the
deadline between operations and reserve a full worker window before spawn.
This is admission control, not preemption of blocking host I/O.
On macOS the required boundary is a fresh process, resource limits, closed
descriptors and a deny-default sandbox profile before receiving guest bytes.
On Windows it is a suspended child in a kill-on-close job (memory, CPU and one
process), a no-capabilities AppContainer, only inherited IPC handles, then
resume. A job alone limits resources, not access. Do not mark a target
supported until its containment and negative tests run on that target.

## What authors ship

The manifest and worker protocol use one exact integer revision, currently
`api: 3`. The host advertises it in `plugin:schema` (`properties.api.const`).
There is no guest handshake or downgrade. The package's `version` is its
own release number, not a protocol range. Revision 3 hosts accept existing
revision 3 packages, including the [archived release](test/garden-1.0.0.tgz).
Within this revision, additions must be optional for existing packages.
Workers must tolerate additional host input fields; host decoders reject
unknown manifest and reply fields. New required inputs, changes in meaning
and incompatible reply shapes require a new revision. No overlap with
experimental revisions 1 or 2 or the TypeScript API 4 is supported. Port
those packages before installation; changing only the version isn't a port.

`plugin.json` is UTF-8 JSON, at most 16 KiB. Unknown fields, duplicate keys,
duplicate IDs, unsupported APIs and nonempty capabilities are errors.
`lando plugin:schema` emits the structural JSON Schema derived from `Manifest`,
including API 3 and the empty capability list. Admission also checks invariants
such as unique names, valid references, mutually exclusive request kinds and
limits that depend on other fields. Schema validation alone is not admission.
`commands.json` supplies native author command metadata for both text and
machine help. Installed command help comes from the selected descriptor, not
from running the guest.

```json
{
  "api": 3, "name": "@garden/tools", "version": "1.0.0", "capabilities": [],
  "serviceTypes": [{"id":"garden","base":"l337","artifacts":{"default":"nginx:alpine"},"port":80,"resolution":{}}],
  "commands": [{"id":"garden:greet","summary":"Greet a visitor."}],
  "entry": "index.js"
}
```

Service types are family contributions. A pure alias such as
`{"id":"garden-inbox","base":"lando","aliasOf":"mailpit"}` runs the
bundled resolver and retains its canonical service, launcher and feature IDs.
An alias cannot supply a resolver, defaults, images or versions. Use `extends`
instead to keep the new type's identity and add defaults.
For a new type, `base`, optional built-in `extends`,
versions and artifacts, image identity, planned port, project file requests
and a resolution feed the planner. Specify either `resolution` or `worker: true`.
Both produce a `TypeResolution`: optional `defaults` (one `ServiceDefaults`)
and `features` (IDs from this package's `serviceFeatures`). Defaults can set
process, environment, endpoints, storage, app mount, probes, dependencies,
tooling and launchers. They can bind a parent connection's typed password
to an environment field, not read its value.
Storage defaults apply only when the author supplied no storage. With
`kind: "data"` (the default), `store` names an authored store. With
`kind: "service-data"`, `store` is a role like `meilisearch-data`. The
planner derives the volume name from the app's data identity, service and
role, and records service ownership. An HTTP endpoint contributes routing
intent, not permission to publish a route or issue a certificate.
For a standalone type, `phpMail` names a primary TCP endpoint declared by
the resolved family, for example `"phpMail": "smtp"`. Missing, non-primary
and non-TCP endpoints fail planning. An alias or extension cannot override
this declaration. A Mailpit alias inherits its native wiring.
There are no guest fields for peer facts, log sources or certificate intent.
A worker resolver gets the service name, app name, data name, `host.{os,arch}`,
`service.{type,port,environment}` and only authorized declared files. It
never receives a service document or host account. A worker type declares
`environmentInputs` by exact name. Absent keys are omitted. Present keys
require a string and a separate `resolve-environment` effect grant per
service name and type, even for innocuous names. A grant covers future
values at that site, not another service. It can refuse
invalid settings with the same `failure` shape as a command. A validated
refusal becomes `PluginDocumentError`, not a worker crash. Planner
validation and lowering are never guest operations. Reject unsupported
defaults before emitting a partial plan. App selectors choose siblings. Substitutions
are closed over `service`, `app`, `dataName`, `version`, `port`, never
environment, secrets, paths or evaluation.
Command descriptors are inert. Only a package with a worker has `entry`,
always `index.js` (UTF-8, at most 16 KiB). Its strict expression evaluates to
a function. A command receives `{kind:"command",command,args,flags,format,inputs}`
and returns `{kind:"result",result,text}` or `{kind:"failure",code,message,remediation}`.
Text is printable UTF-8. The wire budget is 64 KiB minus two bytes for
framing. The host collects every declared input by request ID before the
single call. Each requires an app effect grant and `--allow-request=ID`.
Inputs are bounded project text, app info or a named service argv result.
No worker can ask for more data or resume. Author tests have no host authority.
`plugin:test [PATH] --command=ID [--inputs=JSON] [-- ARGS...]` selects a
command by ID. `meta:plugin:test` also accepts an omitted ID for a package
with exactly one command. Both require the exact set of request IDs as
keys, with string, `{name,services}` or `{exitCode,stdout,stderr}` values
respectively. Each calls one local command in JSON format without installing
or granting the package. Neither falls back to real inputs.

### Provider diagnostics

`doctorChecks` lists distinct local IDs, each a lowercase token of at most
128 bytes. Like commands, checks require `entry: "index.js"`. When `doctor`
collects the provider section inside an app, the host invokes each active
check with `{kind:"doctor",check,executable:{runningAsLando,candidate,same?}}`.
`candidate` is `missing`, `ambiguous`, `found` or `skipped`. `same` compares
the resolved paths only when both are known. The host observes `lando` on
PATH once. The worker gets no paths, environment, command output or broker.

Return `{status,runtimeStatus,advice?}`. Status is `pass`, `warn` or
`fail`; the host maps it to `info`, `warn` or `error` severity. Use a
lowercase token of at most 128 bytes for `runtimeStatus` and up to 2000
bytes of printable text for `advice`. The host redacts advice and displays
it as a manual solution, never a command. It supplies the contributor and
namespaces the check as `PACKAGE:ID` before counting, filtering and paging.
A valid failure counts toward the exit status. An invalid reply or worker
failure skips that check, not the rest of the section.

### Terminal observers

`commandTerminal: true` requires `entry`. The worker receives
`{kind:"command-terminal",event:{commandId,durationMs,failureTag?},config:{enabled,thresholdMs,commands}}`.
Success omits `failureTag`. This is an outer command event, with no argv,
result, error details or broker inputs. A response is `{}` or
`{notification:{_tag:"notify.desktop",title,body?,urgency?}}`. The host
accepts printable titles up to 256 bytes, bodies up to 4096 bytes and
`info`, `success` or `failure` urgency. It redacts before framing.

The CLI delivers the terminal outcome of start, restart, rebuild, stop
and destroy, including a refused confirmation. Streamed JSON and NDJSON
carry event frames before the result. With the JSON renderer, other
routes send raw notification JSON to stderr. A projection, YAML document
or `--jq` result stays alone on stdout. Without either route the host
skips dispatch. This is not desktop delivery.

The host checks the original activation and rechecks each worker's owner.
Disabled notifications, previews and failures before dispatch skip the
observer. Invalid replies and worker failures cannot change the operation
outcome or request an effect. Observers share the invocation budget.

### Service execution

`postStart` declares named `{id,exec:{service,argv}}` tasks. Select them
in order with `x-lando-post-start: ["owner#id"]` (at most 16, no repeats).
The service must exist. `extensions["@lando/sdk/post-start"]` describes
the selection, owner digest, argv, current approval and `onFailure: "stop"`.
`ops.ActivationHooks` checks the selection and task grants before apply.
After apply, still under the app lock, run each task once in order on every
start, restart or rebuild, even when the provider kept the containers. Reload the app
for each `sdk.run_post_start` call. Rediscover the active package, compare
the digest and exact action, and check the grant again. A refusal, provider
failure or nonzero task exit fails the operation and skips later tasks
without rolling back the start.

`extensions["@lando/sdk/tooling"]` lists only plugin actions that won
planning. Each entry identifies the owner, service, argv, optional user and
directory, and an `effect` digest. Reject additional arguments. The current
action must match the applied entry and the applied plan's effective tooling
and provenance. Tooling and command inputs use `ops.with_applied` to acquire
the app lock independently of start. All three paths compare the current
selection with `extensions["@lando/sdk/activation"]` in the applied record.

`ops.AppliedSession.execute` verifies the applied target under the lock.
`provider_runtime.verified_exec_target` checks the managed engine, ownership,
running state, read-only helper mount and create fingerprint before opening
the supervised stream by container ID. There is no general `app:exec` fallback.
Reserve 32 KiB per action for stdout and stderr combined. Stop the stream on
overflow or timeout. Decode complete UTF-8 channels and redact patterns and
known secret literals from applied environment, dotenv and database fields
before returning output to a worker or the CLI. Refuse secret files and
unresolved environment or password values.

Before dispatching an installed command, check every request grant, probe all
file and running service targets, and check worker support, the invocation
budget and the input frame with the declared capture limits. Check authority
again at use. A race, timeout, JSON escaping expansion or guest failure can
still interrupt a batch. `effectsStarted` counts dispatches, not successes:
zero means refusal before dispatch; never assume rollback after dispatch.
Post-start actions are checked as a batch against the running app, then
rechecked individually. Failure there does not undo the native start.

### Package boundaries

No guest OS callbacks, secret resolution, stdio, async jobs, arbitrary paths
or environment. A directory or a tar/tar.gz (including npm's `package/`
wrapper) is transport, not executable input. Only the contract files
constitute the plugin. Read at most 4 MiB of archive, expand at most 8 MiB
in memory and never extract to the project. Reject links and unsafe paths
even in ignored members.

## Admission, not replay

Use **fresh same-process typed contributions**, not persistent execution
receipts. Select by package name across system, user and nearest app, later
scope replacing earlier before applying disables. Keep the original selection
slot as in `engine/src/plugins/manifest-selection.ts`. Reserve built-in owners
and tokens: external data must not replace privileged built-in implementations.
Only active packages claim IDs. First active command owner wins with a
diagnostic. Duplicate service types or feature IDs fail planning. Never
fall back through an untrusted or disabled winner. Project discovery skips
unselected links before capture. `plugin:list` inventories registrations
including inactive descriptors and their declared requests.

Installation only registers data. The user store, never the
project, owns grants binding scope, registry location, package name, link
target if any, and SHA-256 over the exact manifest and entry bytes with
unambiguous framing. Recompute from a bounded no-follow snapshot on every
invocation. Changes to either file, location, capabilities or API require new
consent. A link is a user-owned reference, not a filesystem symlink to follow.
Removal drops the corresponding grants. A project may supply copies, not
arbitrary host links or grants. Before consent, inspect declarations but
do not execute code, apply defaults or perform requested actions.
Neither `--trust-project`, a name wildcard, a serialized proposal, a challenge
nor the old `plugin-trust.yml` authoring-root list can authorize execution.

`plugins/registry-v2.json` stores copies and user links, never consent.
Each registration has a default and may retain staged releases. Pick the
winning scope first, then match the app's digest against captured bytes.
Staging checks for duplicate releases and refuses a pre-existing grant
for the incoming identity under the consent lock. It publishes by comparing
the original registry bytes, leaving the default and its grants intact.
Package review can name any retained digest. Activation and effects must
match the current winner and pin. Revoke and remove cover the entire
registration.
`trust.check_plugin` and `trust.approve_plugin` use the shared user
`native-plugin-consent.json` bucket. Each grant requires `--digest` for
the reviewed package. Add `--app` for activation at the current absolute
project root. Add `--effects` as well to approve one action there. The
effect digest binds the kind, subject and complete request, including any
byte limit or argv. Service execution also binds the app root, installation,
resolved document and plugin and task selections. Tooling binds the winning
action, including its user and directory. The store checks prerequisites
and observes the registration and execution target again under its lock.
Before each worker and broker effect, rediscover the active registration.
`plugin:list` and the effect grant receipt identify the data disclosed to
the worker: file contents, stdout and stderr, app and service names, or a
named environment value. Redaction cannot guarantee these inputs contain
no secrets. A worker can include granted data in its output.
Check the effect grant before the action. A resolver read also requires
`--allow-file=TYPE:PATH` for this invocation. Revocation blocks new calls
and subsequent checks, not work already admitted.

`sdk_planning.plan_project(plugins, loaded, host, move config)` takes the
invocation's `sdk.Plugins`, `landofile.LoadScoped`, resolver host facts and
`planner.PlanConfig`. The activation and observer selection stay outside
the public plan.
The admitted plan must also round-trip through
the plan codec. There is no JSON decoder for authority. A command
result is display data, never a plan input. Rebuild the snapshot per plan; a future
plan cache must include the selection, consent and input facts or replan.
Approval for applying a plan, using a provider, reading project files or
exposing secrets remains a separate host decision.

## Demand and boundaries

Survey: `sdk/src/schema/plugin.ts`, `sdk/src/services/{plugins,features,app-features}.ts`,
the 17 `plugins/*/src/index.ts` registrations, `templates/plugin` and the
authoring, discovery, trust, link and test guides. The inventory in
`sdk/inventory.blood` counts descriptors, not implementations. Four packages
have command surfaces and one of those also supplies service types. **Zero
of 17 complete implementations are just data.** Do not count a declared
provider ID or an image default as the corresponding implementation.

Coverage below is vocabulary, not a claim of implementation parity.

| Bundled owner | Contribution kinds and contract coverage | Missing or intentionally native |
| --- | --- | --- |
| service-lando | Service families, service and app defaults, commands | Global services, full inheritance, profile and feature parity |
| github-actions | Command, declared workflow reads | Arbitrary workflow enumeration |
| schedule | App defaults and commands | Scheduler lowering and daemon operation |
| sql | Commands, service argv | Snapshot participants, database movement |
| notify-lando | Validated terminal events on app lifecycle commands | Installation commands and desktop delivery |
| lando3 | Read-only executable shadow check | Translation, resource inspection and executable location |
| lando4 | No translator | Translation |
| template-mustache | Whole-file render command with explicit context | Engine selection before YAML loading |
| proxy-traefik | No router or global services | Native route publication and TLS |
| ssh-agent | No agent or global services | Native socket custody |
| provider-docker | No provider | Native daemon access |
| provider-podman | No provider | Native daemon access |
| provider-lando | No provider | Native runtime ownership |
| file-sync-mutagen | No sync engine | Native synchronization |
| ca-mkcert | No CA | Native certificate signing |
| secret-store-1password | No secret store | Native secret resolution |
| renderer-lando | No renderer | Native terminal ownership |

Recipes and template files require the owning merger and scaffold policies
before admission. Dynamic features must not replace arbitrary documents.
The old scaffold's provider and template-engine variants are not evidence
that a guest should get host authority. Unsupported kinds fail at decode.

### Decisions that stay native

* **Pre-YAML templates:** only the host can select an engine before parsing
  a layer. A package selected by the resulting YAML cannot be trusted to
  produce that YAML. No registry search, worker call or implicit access to
  host environment variables occurs at this point. A command can render
  explicit text with explicit context, but its output is not loaded as a
  project. An unsupported whole-file directive blocks the load.
* **Resolved neighbors:** service resolvers run once before the planner
  settles references. Replaying a worker on each pass would repeat reads and
  make the result depend on traversal order. App features select authored
  names and type IDs, not inferred PHP membership or database credentials.
  Cross-service wiring uses host-owned rules over resolved drafts. An argv
  or environment default cannot interpolate a neighbor's configuration.
* **Lifecycle phases:** `resolve` computes defaults without applying them.
  `before_apply` is a repeatable host check, not an action. `post-start`
  runs selected tasks after apply and route publication on start, restart
  and rebuild, under the app lock. `command-terminal` observes one outer
  outcome after the operation, including stop and destroy. Neither a
  preview nor a failed preflight runs tasks. No guest pre-stop, destroy,
  rollback or recovery callbacks can hold cleanup hostage.
* **Datasets and SQL:** a broker result is one bounded UTF-8 message,
  not a byte stream. The host owns source and destination selection,
  credentials, verification, backpressure, cancellation, staging, cleanup
  and publication. A dump, restore or dataset transfer cannot use a worker
  as a pipe or treat a partial capture as a complete artifact. API 3 offers
  no streaming or snapshot-participant registration.
* **Schedule:** a post-start task is one bounded action. Scheduler supervision
  owns long-lived sidecars, user-specific state, time zones, overlap policy,
  job limits and cancellation. A worker must not outlive its invocation.
* **GitHub Actions:** acquiring the repository's workflow inventory requires
  directory identity checks, bounded enumeration, safe opens and per-file
  diagnostics. An approved read of one declared file is not permission to
  walk a checkout or follow links.
* **Providers:** engine selection, ownership proofs, locks, transport,
  cancellation and cleanup must remain with the host. A guest must never
  receive a daemon socket or turn an unverified plan into an exec target.
* **Mailpit:** the example declares its receiving endpoint. `mailFrom`
  chooses resolved PHP senders (all by default, none for `false`, or named
  PHP services). Each sender needs proof of its base family before a pinned
  `msmtp` build step can run as root. A replacement build can invalidate
  that proof. Sender validation, dependency wiring and build keys therefore
  belong to native PHP planning, not a guest sibling selector. The receiver's
  package appears in the service approval for each affected sender, including
  when the receiver uses an alias. No worker receives a sender's environment,
  image provenance or build commands.
