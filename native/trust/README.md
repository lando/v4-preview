# Trust and consent

Project approvals cross between the reference and native CLIs. Native plugin
execution grants do not. A saved grant says what was reviewed, not what is
present now. The host must observe the inputs again immediately before use
and run only what it verified. An unsupported or incomplete observation is
a refusal, not an empty request.

## Project approval wire contract

`<userConfRoot>/host-approvals.json` is a StateStore JSON envelope:
`{version: 3, writtenBy?: string, data: [{canonicalRoot, scope, digest}]}`.
Each digest is 64 lowercase hex characters. New writes are mode `0600`;
mutation uses the StateStore advisory lock for that path (`.lck`). No command
text, credentials, environment values or secret values go in the file. Old
versions count as absent; future versions are refused, not overwritten.

In the table, `H(domain, input)` is lowercase SHA-256 of the UTF-8 canonical
JSON for `["lando-project-host-approval", 3, domain, input]`. Canonical JSON
sorts object keys by UTF-16 code unit, preserves array order and uses JSON
string and number serialization. Undefined object fields are omitted;
undefined array entries are null. `E(content, links)` is
`H("exposure", [content, links])`. `links` is normally empty; for settings
that carry host paths it is the ordered list of `[observedPath, physicalPath]`
pairs for paths whose physical destination differs.

| Trigger | Scope and exact digest input |
| --- | --- |
| Enabled host tooling command or dynamic host variable command; a reached project task is covered even when requested indirectly | `tooling:<name>`: `H("tooling", [name, task, ...captures])`. The task is the reviewed declaration. |
| Active host event step, including host work reached through a `lando:` step or its event hooks | `event:<event>`: `H("event-command", [event, declaredStep, ...outsideTargets, ...captures])`. Targets are ordered observations of literal paths: `{kind: "file" / "dangling" / "inside", target}` or `{kind: "unreadable"}`. The `inside` observation applies only to a folder; a proven in-project file has no entry. The event step's list index is not included. Reached tasks, scripts and further hooks have their own grants. |
| Execution of a project `.lando/scripts/` command | `script:<relativePath>`: `H("script", [physicalPath, sha256Hex(fileBytes)])`. Check resolution and bytes again and run the reviewed snapshot. |
| Selected executable TypeScript Landofile layer, before loading it | `typescript:<relativePath>`: SHA-256 of canonical JSON `["lando-typescript-approval", 3, physicalSources, hashesByPhysicalPath, closureEdges, closureLinks]`. Hashes cover bytes of the selected entry and all observed file dependencies. Edges carry importer, resolution mode, literal specifier and target. An unresolvable, nonliteral or unstable closure is not approvable. |
| Git include needs host credentials (not anonymous access or a cache hit that needs no credentials) | `git:<H("git-repository", url)>`: `H("git-credentials", [url, authentication])` using the selected URL and authentication mode. |
| Outside bind or config mount | `bind:<service>:<target>`: `E(["read", target, physicalSource, excludes], [])`; add the corresponding `"write"` digest for a writable mount. Default excludes are `[]`. |
| Native plugin type or feature applied to a service, including a derived service | `plugin-service:<name>`: `H("plugin-service", [contributing package review records, effective service])`. Only `metadata.resolvedAt` is replaced with null. This is a project grant, not permission to disclose data to the worker. |
| Outside env file or image build context | `env-file:<JSON of authored list path without index>` or `build-context:<service>`: `E(physicalPath, [])`. Paths resolve relative to the applicable source; neither file bytes nor build tree contents are in this grant. |
| Outside secret file actually granted to a service or build | `secret-file:<name>`: for each authored recipient, `E([physicalPath, service, ["file", target] or ["build", id], uid, gid, mode], [])`. Without an authored recipient, `E([physicalPath], [])`. |
| Effective `privileged`, added capabilities beyond the common defaults, devices, GPUs, reserved devices, loosening `security_opt`, or remote-output logging | `container-security:<JSON of setting path>`: `E(part, links)` per part. Scalar and non-list settings use the value. `cap_add` uses the additional capabilities after `cap_drop`; `security_opt` groups loosening entries by option name in order, replacing each inline or read seccomp profile with `["seccomp", sha256Hex(profileTextWithoutWhitespaceOutsideStrings)]`. Other lists use each entry and include resolved host-device links. Where no parts can be split, the value is the part. |
| Host-target readiness command | `readiness-command:<JSON of setting path>`: `E(command, [])` for the executable plan, using the authored command value at review. |
| Host SSH or GPG agent forwarding | `agent-forwarding:<JSON of setting path>`: `E([...exposedAuthoredValues, resolvedAgent], links)`; include the configured socket's link if it resolves elsewhere. |
| A project reads a set host environment variable during evaluation, include loading, a container task/event, a used environment-backed secret, or proxy credential inheritance | `environment:<name>`: `E(name, [])`. Dynamic/all-environment reads use `"*"`. A saved `environment:*` with `E("*", [])` also covers each named read, except during a replacement review. No variable values are hashed. |
| A reachable secret reference in project settings or a container task/event, including bound-text parts | `secret-reference:<reference>`: `E(reference, [])`. The secret's value or existence does not enter the decision. |

For tooling and events `captures` is empty or one array of `{path, captures}`
records, sorted by JSON path relative to the task or step. Keep frozen
project values; omit capture keys beginning with `["env",` or `["secrets",`.
An expression-generated path cannot confer authority to follow an outside
link. Operations review what they can reach before starting work and check
again at execution; check-only callers never turn a flag into consent.

Unset variables and `USER`, `LOGNAME`, `HOME`, `UID`, `GID`, `LANG`, `LC_ALL`,
`TZ`, `PWD`, `SHELL`, `TERM`, `CI`, `CI_PIPELINE_ID`, `CI_JOB_ID`,
`CI_COMMIT_SHA`, `GITHUB_RUN_ID`, `GITHUB_RUN_NUMBER`, `GITHUB_RUN_ATTEMPT`,
and `GITHUB_SHA` are exempt. Project-file values do not count as host
environment reads. Host-only steps use their own code grants, not separate
variable or secret grants. `shellenv` affects PATH and has no approval.
Project-contained files, ordinary container configuration, user-supplied
command-line paths, and settings that only reduce privileges do not ask.
`logging.options.path`, unreviewable Compose overrides under
`providers.compose`, and an unreviewable agent sandbox must not be approved.

All digests in a grant must match the canonical root and scope; removing
one part can leave a narrower request fully covered. Changing a covered
command, dependency, effective option or physical path requires a new
grant unless it was already approved. A pinned directory that changes
identity or becomes unreadable during use invalidates the current review.
An answer adds to existing approvals; ordinary added approvals retain the
latest 1,000 per reviewed project, plus Git credentials and the grants
renewed by that answer. `app:trust` atomically replaces the reviewed
project's previous grants (except Git credentials), without removing
grants added concurrently. `app:trust list` lists saved roots without
loading them. `app:trust revoke` (`--revoke`) removes every grant for the
root without executing its source. `--trust-project` applies to the
selected project and the current eligible request; not to dry-run
previews, changed routed scripts, or flags after `--`.

Recipe scratch answers are invocation-only. A fork may reuse source
approvals only where its verified inputs still match. A template can
enroll project grants only after verified affirmative template consent,
final publication and revalidation under the destination's mutation lock.
Its review fingerprint is `H("template-exposure", [actionFingerprint,
[root, device, inode], sortedFinalFiles, grants])`. The template receipt
itself cannot save or satisfy a project grant.

## Refusals

`HostApprovalRequiredError` carries `appRoot`, nonempty `items`, `message`
and `remediation`. Items identify `kind`, `file`, `path` and optionally
masked `detail`, `outside` and `changed`, not sensitive values. A grant
previously approved for different content marks a changed setting, except
list entry scopes (`event:`, `env-file:`, `environment:`, `secret-reference:`).

| Condition | Remediation |
| --- | --- |
| Missing grant, including non-interactive execution | “Review the listed items, then run `lando app:trust`, or pass `--trust-project` to a command that asks for approval, such as `lando start`.” Preview stops after `lando app:trust`; a check-only caller says the items are unapproved or changed. |
| Declined or cancelled review | Do not use the requested access; rerun if you change your mind. A negative answer ends asking for that invocation. |
| Root moved, replaced or unreadable | Check that nothing else is changing the directory and rerun. For a changed Git root, review the Git include and rerun. |
| Outside path moved or could not be followed | Make the path resolvable, review where it leads and retry. Do not use a path that changed after review. |
| Invalid Landofile, unresolved exposure or unsupported option | Fix the reported configuration. Where it cannot be planned, run `lando app:config:lint`, fix its errors and rerun. Checked settings may need a supported plain value. |
| Unverifiable script or TypeScript dependency | Review the script and rerun `lando app:trust`; for TypeScript, use resolvable literal imports and readable sources and dependencies, then approve the current configuration. |
| Approval unavailable in this runtime | Use a runtime with project approval configured and review the current project. |
| Concurrent revocation during approval | Rerun so the review includes the removed grants. |
| Store path, lock, version, decoding or access failure | Report why saved approval could not be read or written. Fix access or lock contention, restore a safe backup or reapprove, or use the compatible newer version. `app:trust` operations that address state directly can return `StateStoreError`. |
| Scratch approval missing | Review at the source app if applicable, or approve the individual scratch invocation. A source grant cannot cover what differs in the fork. |

CLI argument errors, including conflicting action/flags, are
`CommandInputValidationError`; choose one action and give valid arguments.
If no project can be located, `LandofileNotFoundError` directs the user to
the project directory or a valid Landofile.

## Native plugin execution

The SDK supplies the digest of the observed package, the registration
identity (name, scope, registry root, link), the canonical app root for
activation, and any digest of the reviewed effects. The store records
three independent grants: review of package bytes, activation of those
bytes for one app, and review of effects for that activation. No grant
implies another. A changed package, scope, root, link, app or effects
digest does not match. Registration removal/replacement must revoke its
grants before reuse. The SDK owns observation and request semantics,
including the exact package and effects bytes it digests; trust compares
those opaque lowercase SHA-256 digests and never hashes a receipt.

Native grants use `<userConfRoot>/native-plugin-consent.json`, a StateStore
JSON envelope version 1, mode `0600`, with advisory mutation locking. Its
data array has `{kind, plugin, digest}` for package review, also `appRoot`
for `activation`, and additionally `effectsDigest` for `effects`.
`plugin` is `{name, scope, root, link}`; an installed package uses an empty
link. Missing approval becomes an intent naming the missing grant; an
unavailable or unsafe store refuses authorization. Review the installed
bytes, activate for the named app, or review the current effects as
indicated. Installation authorization, including npm name grants, is
separate and never grants native execution.

## Intentional differences

- **Unsafe-record refusal.** Native refuses symlinked, nonregular, wrong
  owner, group- or world-writable, and corrupt approval records; it reports
  why and does not silently replace the file. A safely written reference
  record is interoperable. The reference can follow a link or use a
  group-writable record, and can quarantine corrupt bucket data.
- **No name-only plugin execution consent.** The reference's
  `plugin:trust` and `meta:plugin:trust-authoring-root` manage the two
  name/path lists of `plugin-trust.yml` for reference plugins. Native
  authorization never reads or writes that file.
- **Unavailable owner proof.** The state adapter can prove the owner and
  mode of the opened record on POSIX. On Windows it fails closed rather
  than trusting permissions it cannot prove.

## Lifecycle and run handoff

1. Pin the selected root with `observe_project_root` before loading; pair that document with the executable plan in `ProjectInput`.
2. At admission, call `observe_project`, then `discover_project` with the operation and hooks actually reachable.
3. Build the request with `discovered_request`; an unreviewable item refuses the request in every mode.
4. Call `check_project` in `.Ask` for interactive admission, or `.NonInteractive` to refuse a missing grant without prompting.
5. On a real operation, `--trust-project` permits `.Ask` and supplies an affirmative answer only for the pinned invocation root and reviewed digests.
6. On an affirmative answer, call `approve_project` with an observer that rebuilds the request under the write lock; never use `.Replace` here.
7. Use `.Preview` for dry runs: report missing grants, never prompt or write, even with `--trust-project`.
8. For routed scripts, hold only the exact reviewed records and pass them as `OperationCheck.temporary`; never reapprove a changed script at use.
9. Immediately before each effect, call `check_operation` with the pinned root and original `ProjectInput`; stop on `.Refused`, even with the flag.
10. Execute only the returned `ScriptSnapshot` bytes, never reopen the path; don't reuse a check result for another effect.

## Review, plugin consent, and proof

- For review, call `observe_project(root, ProjectInput)`, then
  `discover_project(input, facts, .Review)`. The second call is pure.
  `discovered_request` refuses the entire review if any item is
  unreviewable. Use it with `.Replace` to construct the review request
  and again in the observer passed to `approve_project`.
- `sdk`: use `check_plugin`, review only `PluginIntent.missing()`, and
  pass an affirmative answer and fresh observer to `approve_plugin`.
  Re-observe before activation or use of effects. Revoke by registration
  before removal or replacement. This is the consent store, not a second
  package registry.

`trust/caller` is a compiling test consumer of the public package, not a
shipping Lando command. It exercises host tooling, a host event, and a
service's named environment read. Its differential runs the real reference
`app:trust`, host tooling and dry-run start against the same projects and
state files. The operation tests also check a changed script, a symlinked
script, and an outside env file. A symlinked script is now an explicit
unreviewable item; the reference script inventory skips symlink entries.
The script reader currently proves the opened file's location on Linux
and refuses when that proof is unavailable.

Discovery does not yet have enough native evidence to issue every
reference grant. Name-only loader environment dependencies lack the
read's location. Unverified hook reach, device access, seccomp profiles,
and host agent or proxy resolution are explicitly unreviewable rather
than saved as consent. Native loading still refuses unsupported
TypeScript and remote includes before execution.

The docs inventory compares item kinds and authored paths, plus stored scope
and digest pairs, in all 321 accepted cases. It supplies reference plans to
native discovery; it does not count reviews through the shipped CLI. The
shipped proof separately exercises approval exchange for a script and an
outside bind. Native review requires a native plan, so it can refuse
configurations the reference reviews, including some Compose binds and
outside env files.

```sh
cd native
.local/blood/blood --frozen build trustcaller.main --release -o /tmp/opencode/trustcaller
python3 -B trust/test-differential.py /path/to/reference-lando /tmp/opencode/trustcaller
python3 -B trust/test-inventory.py /path/to/docs-corpus /path/to/reference-lando /tmp/opencode/trustcaller
python3 -B trust/test-shipped.py /path/to/reference-lando dist/lando /tmp/opencode/trustcaller
```

Reference entry points: `engine/src/project-approval/`,
`landofile/src/typescript-approval-content.ts`,
`core/src/cli/command-specs/app-trust.ts`, and the project-approval,
events, Bun Shell scripts, includes, and plugin trust home guides.
