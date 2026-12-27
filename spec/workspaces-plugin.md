# Lando v4: Workspaces Plugin

> **Normative companion** · [Index](./README.md) · not a numbered part, a work plan, or evidence of implementation.
> **Owns:** the bundled `@lando/workspaces` plugin: its commands, results, schemas, errors, peer protocol, and state. Other contracts stay with their owning sections. Sections here are cited as "Workspaces §n".

A **workspace** is one fresh Git worktree plus the one ordinary Lando app that runs it (§24.8), optionally with one named agent sandbox (§24.3). The plugin runs several side by side, on this machine or on a spare machine the same developer trusts, and accounts for what each machine has been asked to carry.

---

## 1. Happy path

```sh
# Local needs no setup. HEAD is clean and committed.
laptop$ lando workspace:create fix-cart --dry-run --machine auto    # fit and reasons; writes nothing
laptop$ lando workspace:create fix-cart                              # prints the checkout directory

# Spare machine, once, in a checkout you already trust there:
builder$ cd ~/code/shop && lando app:trust       # only if the project has §7.9 covered content
builder$ lando workspace:offer shop --allow agent
# Laptop, once, in the same project (builder is already in your known_hosts):
laptop$ lando workspace:machine:add builder --ssh me@builder.lan --project shop

# A named agent sandbox on builder. The commit must already be on builder.
laptop$ git push && ssh me@builder.lan 'git -C ~/code/shop fetch'
laptop$ lando workspace:create spike --machine builder --agent coder
#   → created, stopped: the new checkout needs its own project host approval on builder
builder$ lando workspace:list --hosted
#   spike  ws_01JD8Z4K6M  stopped (approval-required)  ~/code/shop.worktrees/spike-01jd8z4k
builder$ lando workspace:status ws_01JD8Z4K6M   # verify the checkout before trusting it
# Only if status offers approval: review the requested access on builder.
builder$ (cd ~/code/shop.worktrees/spike-01jd8z4k && lando app:trust)
laptop$ lando workspace:start spike             # claims capacity, starts app and sandbox
laptop$ lando workspace:run spike agent-task --input prompt='Fix the cart total'   # hand over work
laptop$ lando workspace:attach spike            # the sandbox, never a host shell
laptop$ lando workspace:status spike
laptop$ lando workspace:stop spike              # keeps checkout, edits, and data
laptop$ lando workspace:export spike --output ~/spike.patch          # stopped workspaces only
# After preserving files and merging the branch, from outside the workspace:
builder$ lando workspace:remove ws_01JD8Z4K6M   # hosting machine only
```

The plugin adds no Landofile or global-config key, and machine names, trust, budgets, and credentials MUST NOT enter a project file. The worktree gains the managed override §24.8 writes; the base checkout is never edited.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Machine** | One Lando installation under one OS account, named by a client-side alias. Not a `RuntimeProvider` (§5). `local` and `auto` are reserved. |
| **Project** | One client clone: a random `projectId` the client mints per canonical repository root and never deletes. |
| **Offer** | A target-side record: one trusted checkout under a label, with a `generation` minted at creation, a workspace quota, and optional `agent` and `preview` permissions. |
| **Scope** | `(client installationId, projectId)`, plus `(label, offer generation)` over SSH. Every target-side lookup is confined to one. |
| **Claim** | The CPU and memory a workspace holds against the installation's one budget while starting or running. Accounting only. |
| **Use** | A `run`, `attach`, or `preview` in progress. |
| **Origin** | How a request reached the peer handler: `native` (same installation) or `ssh` (Workspaces §7.1). |

## 3. Packaging and boundaries

- Package `@lando/workspaces` under `plugins/workspaces`, manifest `api: 4`, `cspace: workspace`, in the bundled ship list (§1.4, §9.1, §17.2). `disablePlugins` removes it (§9.3); existing workspace apps remain ordinary apps.
- It contributes only `contributes.commands` (§9.4) and depends only on `@lando/sdk`. It MUST NOT import `@lando/core`, `@lando/engine`, or a private package, reimplement an owner's behavior, or add a core service, app kind, provider, contribution family, lifecycle event name (§3.5), or library facade.
- **Cold path.** Bundled descriptors are embedded for listing and routing (§9.7). A command module loads only when that command runs, its help is requested, or an MCP session that allows it builds its schema; otherwise the plugin costs no import, state read, process, or file.
- No host daemon, listener, scheduler, or queue (§14.2): every effect happens inside one foreground command or peer connection.
- `--agent <sandbox>` selects a sandbox the project declares (§24.3); no agent vendor is named.

### 3.1 Prerequisites

The plugin needs these generic operations through `@lando/sdk`. This file does not claim any is available. A command whose prerequisite is absent MUST fail before any mutation with `WorkspaceUnavailableError`, reason `prerequisite-missing`, naming it, and MUST NOT substitute its own implementation.

| Generic operation | Owner | Needed for |
|---|---|---|
| Plugin state and per-key operation locks in command context (the §9.8 `stateStore`). Locks need a shared mode beside the exclusive one, which §9.8 does not define. | §8.3, §9.8, §12.7 | State; Workspaces §9.3. |
| Bundled-only command ids: dispatch resolves the id without app-local discovery and refuses, before importing any module, an owner that is not the bundled plugin. The invocation surface (CLI, MCP) is delivered to the command. | §8.3, §9.3, §9.7 | Every `workspace:*` id. |
| Self-invocation: run one of the plugin's own commands as a child at that command's tier, delivering out of band the trusted parent provenance and canonical repository identity. | §3.4, §8.3 | `native` origin. |
| Dispatch-owner exclusion of a descriptor from event `lando:` steps, host-proxy, and template steps. | §8.5.2.1, §10.10, §23.7 | Workspaces §4. |
| Canonical redaction for text a plugin command relays. | §3.7 | Errors, diagnostics. |
| Private, bounded, exact-byte streaming I/O on a child's pipes, never logged or echoed. | §3.4 | Peer connections. |
| Terminal passthrough for the client side of an interactive session. | §3.4, §8.9 | Attach. |
| From `commands`, open a scoped operation at an explicit canonical root, with app-local discovery off. Only the operation owner builds the required app or provider services, on demand and without resolving a project from the working directory. | §3.2, §3.4, §16.6 | Peer and host-only removal. |
| Worktree `create` and `list` for an exact repository root, and a never-forced guarded `destroy` of volumes and worktree: under the root mutation lock (§6.15) it proves the app stopped and file sync drained (§10.6), repeats the caller's inspection, and deletes only while the result equals the identity passed. | §24.8 | Checkout, removal. |
| Exact-root user-app operations with the native commands' admission, §7.9, and policy checks and with app-local plugin discovery off: detached start of named services and required dependencies, with no profile activation, that outlives the command (§16.6) and reaches §6.7 readiness; the effective service set before start; whole-app stop that drains file sync; observed state including sync drain; tooling-program inspection; tooling invocation that starts no service and grants no host-proxy. | §6.15, §8.6, §9.3, §16.3 | Start, stop, reconcile, run. |
| Named sandbox service resolution, and attach with an operation-owned pseudo-terminal. | §24.3.3 | `--agent`, attach. |
| Read-only §7.9 status for an exact root. | §7.9 | Approval refusal. |
| Inert inspection of a pinned Git directory, common directory and worktree: commit presence, tree listing, cleanliness, untracked and ignored paths, managed override identity and branch containment. Recursively verify and inspect populated submodules regardless of Git's ignore settings. Report and digest their identities, commit pointers, local changes and any worktree-owned submodule metadata, even after deinitialization. Never run configured hooks, fsmonitor, filters, drivers or helpers. | §3.3 | Source, export, removal. |
| From that inspection and a base commit, the Git owner returns a bounded, byte-exact Git patch stream (binary payloads, file modes and gitlinks included) or reports that a change cannot be represented. Distinguish a changed gitlink from edits inside a submodule; never initialize or fetch a submodule. | §3.3 | Export. |
| Private tunnel to a route target, owned by the caller's scope and closed when it ends. | §10.2.2 | Preview. |

**Bootstrap (§3.2).** Every command declares `commands`. Client commands never load a provider. `workspace:peer` can complete `hello` outside any checkout. Only after admission may it or `workspace:remove` open an exact-root operation, using the recorded root or trusted native repository identity, never the caller's working directory.

## 4. Commands

This table is the single owner of the plugin's command surface. No top-level aliases. Every command honors `--format json` (§8.11). `<ws>` is a workspace name in the current project or a `workspaceId`.

| Canonical id | Inputs and defaults | Success result | MCP |
|---|---|---|---|
| `workspace:create` | `[name]` (default generated by the client), `--machine local\|<alias>\|auto` (default `local`), `--ref <commit-ish>` (default `HEAD`), `--agent <sandbox>`, optional `--cpus <n>` and `--memory <size>` (target defaults, Workspaces §9.1), `--ttl <duration>`, `--wait <duration>` (default `0`, max `10m`), `--dry-run`, `--request <id>` | `WorkspaceReceipt`; with `--dry-run`, `WorkspacePlacement` | explicit |
| `workspace:list` | `--all` (every project), `--hosted` (workspaces this installation hosts), `--machine <alias>` (refresh from that machine) | `{ workspaces: WorkspaceInfo[] }` | explicit; recorded only |
| `workspace:status` | `<ws>` | `WorkspaceStatus`, refreshed | explicit |
| `workspace:start` | `<ws>`, `--ttl`, `--wait`, `--request` | `WorkspaceReceipt` | explicit |
| `workspace:stop` | `<ws>`, `--request` | `WorkspaceReceipt` | explicit |
| `workspace:run` | `<ws> <task>`, repeatable `--input <key>=<value>` | `WorkspaceRunResult` (`workspaceId`, `task`, `exitCode`); bounded redacted output in the §8.11.1 envelope | explicit |
| `workspace:attach` | `<ws>` | interactive; `{ workspaceId, sandbox, exitCode }` | never |
| `workspace:export` | `<ws>`, required `--output <file>`, `--max-size <size>` (default `8MiB`, max `32MiB`) | `WorkspaceExport` | never |
| `workspace:preview` | `<ws>`, `--provider <id>`; holds the foreground until interrupted | `{ workspaceId, provider, visibility: "private", ended }` | never |
| `workspace:remove` | `<ws>` hosted here, `--include-ignored`, `--yes` | `{ workspaceId, branch, removed: string[] }` | never |
| `workspace:budget` | `--cpus <n>`, `--memory <size>` (no flags: show) | `{ budget, source, claimed, overcommitted }` | never |
| `workspace:offer` | `<label>`, `--max-workspaces <n>` (default `4`), `--allow <agent,preview>` | `WorkspaceOffer` | never |
| `workspace:offer:list` | none | `{ offers: WorkspaceOffer[] }` | never |
| `workspace:offer:revoke` | `<label>`, `--drain` | `{ label, state, stopped: string[], failed: string[] }` | never |
| `workspace:machine:add` | `<alias>`, `--ssh <user>@<host>[:<port>]`, `--project <label>` | `WorkspaceMachine` | never |
| `workspace:machine:list` | none | `{ machines: WorkspaceMachine[] }` | never |
| `workspace:machine:remove` | `<alias>`, `--forget-workspaces`, `--yes` | `{ alias, forgotten: string[] }` | never |
| `workspace:peer` (hidden) | positional `<request>` and `<response>`, each only `-` (`stdio: "stdin"`, `"stdout"`, §8.3) | protocol frames on stdout; envelope on stderr | never |

- **Units.** `--cpus` is a positive decimal with at most three places. Sizes are positive integers with `MiB` or `GiB`; a claim is at least `256MiB`. Durations take `s`, `m`, `h`, or `d`; `--ttl` is positive, and `--wait 0` makes one attempt.
- No command takes a command tail, raw argv, shell string, target path, environment variable, or credential.
- **Destructive policy (§8.3.1).** `workspace:remove` and `workspace:machine:remove` are `when-needed`; every other id declares `destructive: false` and no `yes`. `--yes` never implies the scope flags `--include-ignored` and `--forget-workspaces`. Consent never crosses the peer protocol.
- Without a terminal, under `--format json`, or under MCP, nothing prompts; a missing decision is a tagged failure naming the flag or the human step.
- **MCP (§10.14).** Nothing is default-allowed. `explicit` ids need `mcp.allow` or `--allow` on host MCP; `never` ids are rejected by `--allow`. Lookups are confined to the session directory's `projectId`: a foreign `workspaceId` or `request` answers `unknown`, `workspace:list` rejects `all`, `hosted`, and `machine`, and no result names another project's workspace or a host directory. Every `workspace:*` id is excluded from sandbox bridges, event `lando:` steps, host-proxy, and template steps.
- **Failures.** A request that does not fully succeed fails with a tagged error; what is known travels as `error.context.receipt` (§8.11.1). `workspace:run` and `workspace:attach` exit with the process's real exit code, a nonzero one as `LandoCommandError` plus the typed result (§8.3). Interruption stays cancellation.

## 5. Receipts and recovery

| Schema | Fields |
|---|---|
| `WorkspaceReceipt` | `requestId`, `workspaceId`, `method`, `delivery` (`settled \| unfinished \| unknown \| undelivered`), `machine?` (`alias`, `installationId`), `placement?`, `workspace?`, `completed?`, `warnings?` (reconcile failures), `next` (`WorkspaceAction[]`) |
| `WorkspacePlacement` | `mode` (`local \| named \| auto`), `chosen?`, `candidates[]`: `machine`, `verdict` (`fits \| fits-after-reconcile \| refused \| unreachable`), `reason`, and when the machine answered `budget`, `claimed`, `reclaimable`, `requested` |
| `WorkspaceInfo` | `workspaceId`, `name`, `project`, `machine`, `state` (Workspaces §9.3, or `pending` before any machine reported it), `reason?`, `generation?`, `commit`, `branch?`, `sandbox?`, `services?` (the set the last start selected), `claim?`, `routes?`, `expiresAt?`, `expired`, `uses?` (counts by kind), `pending?` (`requestId`, `method`), `observedAt?`, `fresh`, `directory?` |
| `WorkspaceStatus` | `workspaceId`, `workspace?`, `pending?` (`requestId`, `method`, `delivery`, `outcome?`, `completed?`), `next` |
| `WorkspaceMachine` | `alias`, `installationId`, `label`, last known `budget?`, `claimed?`, `observedAt?`; no SSH details or target paths |
| `WorkspaceOffer` | `label`, `generation`, `state`, `maxWorkspaces`, `hostedCount`, `allow`; no checkout path |
| `WorkspaceExport` | `path`, `sha256`, `baseCommit`, `headCommit`, `bytes`, `complete`, `omitted[]` (`path`, `reason`: `untracked \| ignored`) |
| `WorkspaceAction` | `id` (a canonical command id), `args`, `flags`, `on` (`client \| target`), `reason` |

- A field is present only when known. `fresh: false` marks recorded state as of `observedAt`. `directory` appears only in native CLI results on the hosting installation, never over SSH or MCP.
- `next` names commands the caller may already invoke, with literal inputs and no path, host, or secret. `on: "target"` is a step for a person at that machine.
- **Stored requests.** Before dispatch the client stores each `create`, `start`, and `stop` as frozen intent under its `requestId`: method, machine, scope, name, resolved commit, agent, explicit CPU and memory, TTL, the workspace `generation` it last observed, and a digest. `workspace:list` shows every unsettled request, as a `pending` row when no machine has reported the workspace. A `run` stores only the task name and an input digest and is never resumed or rerun: unanswered, it fails `outcome-unknown`.
- **Delivery.**

  | Value | Meaning | Resume |
  |---|---|---|
  | `settled` | The target recorded a terminal outcome: success, or a failure that left the workspace settled. | Replays it; nothing runs again, even if the original arrives later. |
  | `unfinished` | The target recorded a checkpoint of `completed` steps: a step failed or the owner crashed. | Runs only the uncompleted steps. |
  | `unknown` | No answer. A target with no record proves nothing; the original may still arrive. | Sends the frozen request to the same machine. |
  | `undelivered` | The connection or `hello` failed before the method frame was written. | A new request, on any machine. |

- **Resume.** `--request <id>` resends the frozen request under its stored scope. An unknown id fails `unknown-request`, a different digest `intent-changed`, and a new create that reuses an unsettled request's name `name-in-use`. Before continuing unfinished work the target rechecks authority, permissions, approval, and locks. It verifies the effects of an interrupted step against the recorded operation identity; if it cannot prove whether the step completed, it stays `partial` rather than repeating the effect or adopting an existing resource.
- **Fence.** Each accepted `create`, `start`, and `stop` increments the workspace `generation`, a stop of a stopped workspace included. A first-seen request whose observed generation is not current is `stale`, and so is the resume of a checkpoint that a later request superseded: a late start never follows a newer stop, nor a late stop a newer start. The remedy is `workspace:status`, then a new request; a host-native request reads the current generation itself.
- **Status.** `workspace:status` asks the same machine about the workspace and any pending request. The target answers `(workspaceId, requestId)` under the stored scope from the record or tombstone alone, before checking the current offer. Removal supersedes every earlier outcome. Only a caller still entitled to `status` gets a fresh observation of the workspace. The client saves the observed generation and delivery; the target neither reconciles nor writes.

Excerpt of a failed `workspace:create spike --machine auto --agent coder` (memory figures and envelope tail elided):

```json
{
  "apiVersion": "v4", "command": "workspace:create", "ok": false,
  "error": {
    "_tag": "WorkspaceUncertainError", "reason": "response-lost",
    "message": "No answer came back from builder. The request may or may not have arrived.",
    "remediation": "Check the workspace's status, then resume the same request on builder. Do not create it elsewhere.",
    "context": { "receipt": {
      "requestId": "req_01JD8Z4K7Q", "workspaceId": "ws_01JD8Z4K6M", "method": "create", "delivery": "unknown",
      "machine": { "alias": "builder", "installationId": "inst_7c1e52" },
      "placement": { "mode": "auto", "chosen": "builder", "candidates": [
        { "machine": "local", "verdict": "refused", "reason": "over-budget",
          "budget": { "cpus": 4 }, "claimed": { "cpus": 4 }, "reclaimable": { "cpus": 0 }, "requested": { "cpus": 2 } },
        { "machine": "builder", "verdict": "fits", "reason": "first-fit",
          "budget": { "cpus": 8 }, "claimed": { "cpus": 2 }, "reclaimable": { "cpus": 0 }, "requested": { "cpus": 2 } } ] },
      "next": [
        { "id": "workspace:status", "args": { "workspace": "ws_01JD8Z4K6M" }, "flags": {}, "on": "client", "reason": "learn-outcome" },
        { "id": "workspace:create", "args": {}, "flags": { "request": "req_01JD8Z4K7Q" }, "on": "client", "reason": "resume-same-machine" } ] } }
  }
}
```

## 6. Enrollment and consent

- **Identity.** An installation mints a random `installationId` on its first state-writing `workspace:*` command; a dry run or quote before that uses an ephemeral one and writes nothing. Authority on a target is the authenticated OS account; ids and scope keep clients and clones apart and do not defend against that account.
- **No project code before admission.** Dispatch, bootstrap, and admission of a `workspace:*` command MUST NOT evaluate a TypeScript Landofile layer, project script, or app-local plugin. Project configuration loads only in an admitted operation, through the exact-root operations and under §7.9.
- **No app-local plugins.** `<root>/.lando/plugins` is host code that §7.9 does not cover (§9.3). Offer refuses a checkout that contains it, create refuses a pinned commit whose tree contains it before a worktree exists, and `start`, `run`, `attach`, and `preview` refuse a workspace root that contains it: `app-plugins`, on every origin and surface. Every exact-root operation runs with app-local discovery off.
- **Offer.** Runs in the main worktree of an existing user-app repository. It records the canonical root, label, a new generation, quota, and permissions, and prints the effective budget. It MUST NOT edit project files, change SSH configuration, fetch, or contact a provider. It states that the checkout's Git hooks run when a worktree is created.
- **Revocation.** `workspace:offer:revoke` denies SSH `create`, `start`, `run`, `attach`, and `preview` and ends open uses (Workspaces §9.3); `status`, `list`, `stop`, and `export` keep working. `--drain` also stops each running workspace and lists failures. Nothing is deleted; the record goes with its last hosted workspace, and a later offer of the label gets a new generation.
- **Binding.** The host MUST already verify under the user's `known_hosts` with strict checking (§10.4); the plugin never adds a host key. `workspace:machine:add` connects with no recorded pins, completes `hello`, then sends an `offer` lookup carrying only the label. It records alias, user, host, port, the verified host key, the `installationId` and user-data-root identity from `hello`, the label, and the generation returned. A project's facts go only to machines bound to it.
- **Local.** `local` needs no offer, binding, or label and has no quota or permission list.
- **Unbinding.** `workspace:machine:remove` deletes a binding after its question and refuses `in-use` while client records point at it. `--forget-workspaces` also drops those records, named in the question and result; the target is untouched. `workspace:list --machine <alias>` on a re-added binding recovers hosted workspaces. Only the hosting machine's native CLI can use `status`, `stop`, `export`, and `remove` by hosted `workspaceId` outside the original scope.

## 7. Trust and transport

The trust model is one developer's own machines and accounts, with no isolation promise beyond §24.3 sandboxes and §6.2.8 egress.

### 7.1 Origin and protocol

- **Origin.** A request is `native` only when the handler was started through self-invocation, whose out-of-band provenance also supplies the parent's repository identity and surface. Origin is never read from a frame, environment variable, working directory, or input; without that provenance the handler is `ssh`.
- **SSH.** The client runs `ssh` with no terminal and the fixed remote command `lando workspace:peer - - --format json`; no caller input reaches the remote command. `lando` (§17.7) MUST resolve on the PATH the target account gets for a non-interactive SSH command. The envelope and rendering go to stderr (§8.11.3), which the client reads bounded and redacted as diagnostics.
- The connection MUST use the user's `known_hosts` with strict checking, pin the recorded host key and user once a binding exists, and disable agent, X11, and port forwarding, local commands, and environment sending whatever the user's SSH configuration says (§9.5.1, §10.4).
- **Exchange.** One connection carries one `hello` request and response, then exactly one method request and response. Control frames are length-prefixed, versioned JSON decoded by schema, at most 512 KiB each.
- **Streams.** After its response, `export` sends exact-byte data frames of at most 64 KiB, closed by `end` with total bytes and SHA-256; `attach` carries data and resize frames both ways, closed by `exit` with the exit code; `preview` holds the connection and closes with `end` and a reason. `run` returns only redacted output in its response, truncated with a flag. Raw task output and patches never enter a control frame, result, or log.
- **Abort.** A malformed, oversized, out-of-sequence, or unknown-version frame, a missing `end` or `exit`, a digest mismatch, or a dropped connection aborts the exchange: the handler reaps its task, session, or tunnel, never a detached app; the client deletes a partial export; request records stay.
- Closed methods: `hello`, `offer`, `quote`, `create`, `status`, `list`, `start`, `stop`, `run`, `attach`, `export`, `preview`. None takes a path; a workspace is addressed only by id.
- The handler runs outside every app root and reaches a checkout only through its recorded root or, for a native quote or create, the delivered repository identity.

### 7.2 Remote checks

For `ssh` origin, in order:

1. **Transport.** SSH verifies host key and account. A remote shell that cannot find `lando` fails `command-missing`.
2. **`hello`** carries only the protocol version and client `installationId`. The response MUST be a valid frame naming Lando API `v4`, a supported protocol version, and the target's `installationId` and user-data-root identity; anything else, such as another program named `lando`, fails `not-lando-v4`. Both failures name §17.7 and the SSH PATH.
3. **Pins.** With a binding, an `installationId` or root that differs from the recorded one fails `installation-mismatch`.
4. **Method frame.** Enrollment sends only the label for `offer`. Every other method sends `projectId`, label, and offer generation.
5. **Target, before reading project files.** Require the plugin enabled. Enrollment returns the active offer for that label. For other methods, answer recorded outcomes per Workspaces §5; otherwise verify the offer generation, state, permissions, and workspace scope.

A failed target check answers `denied` with one closed reason and no project detail: `unsupported-version`, `disabled`, `not-offered`, `stale-offer`, `revoked`, `not-permitted`, `unknown-workspace`. The client never repairs a binding; the remedy is `workspace:machine:add` again.

### 7.3 Authority that does not travel

- **§7.9.** The target checks the base checkout before reading its configuration and the workspace root before start and run. Covered content needs approval at that root for that digest; no request field, MCP input, or other root's approval satisfies it. On `approval-required`, direct the person to `workspace:status <workspaceId>` on the host from outside the workspace. Only native host status may suggest `lando app:trust` in the reported directory, after verifying the Git pin, stopped app, drained sync, and absence of `.lando/plugins`. Warn the person to keep writers stopped and review the requested access: `app:trust` itself discovers app-local plugins.
- **Start.** The handler starts the app's unprofiled services and, with `--agent`, that sandbox service with its required dependencies, by service name. It activates no profile and ignores `LANDO_PROFILES`. Before starting it refuses `agent-not-permitted` when the effective service set holds a sandbox service other than the recorded one, or any sandbox service over SSH without `agent` in the offer. The set is reported as `services`. No other method starts anything.
- `quote` and `--dry-run` never read the pinned commit's configuration. `attach` enters only the sandbox recorded at create.
- **Run.** `workspace:run` accepts only a tooling task declared in the workspace app's Landofile, with inputs bound by name through its schema (§8.5.1). Preflight inspects the compiled program, including referenced tasks, hooks, and fired events, and refuses before anything runs: `host-task` for a `:host` site or a `lando:` step, `destructive-task`, `unresolved-task`, `sensitive-input` for a task that declares one, and `agent-not-permitted` for a site in a sandbox service the start gate would not have selected, even one running out of band. At dispatch every target service MUST be observed running, else `not-running`. Cancellation or a dropped connection reaps the task.
- Secret references resolve on the machine that runs the app (§9.5.1); a missing one is reported by reference id.
- **Preview.** Over SSH, preview needs `preview` in the offer. The handler opens one `private`, owning-identity tunnel to the workspace's primary route as a sensitive target (§10.2.2, §24.6), using `--provider` or the sole private-capable provider, and owns it for the life of the command; nothing is recorded. The link travels in a display-only field outside the result schema, reaches only the interactive human renderer, and MUST NOT enter a result, state, event, or log.

## 8. Source, checkout, and handoff

- **Source.** The client resolves `--ref` once to a full commit id, which the target MUST already contain (`commit-missing`); the plugin never fetches, pushes, or syncs. With no `--ref`, tracked changes or untracked files in the client checkout fail `source-dirty`; an explicit `--ref` means that commit only.
- **Create.** The target delegates to §24.8 create with worktree name `<name>-<id8>`, the pinned commit, and new branch `lando/workspace/<name>-<id8>`, where `<id8>` comes from `workspaceId`. The name must be a single valid worktree slug, never a path or ref. An existing branch, worktree, or app of that name is refused `name-in-use`, never adopted. It passes no seeding, checkpoint, or local-override copy and never edits authored service resource limits.
- **Git pin.** Create records the worktree's Git directory, the common directory, and the identity of the repository's own record of that worktree and its root. Every later inspection passes those pins and first verifies them. The Git owner verifies each populated submodule's worktree and metadata against its parent before descending. A redirected `.git` file, backlink or configuration at any level fails `git-redirected`.
- **Not startable.** A created workspace that needs approval, or whose start failed with the app observed stopped, is retained `stopped` with a `reason` and no claim.
- **Export.** Under the exclusive operation lock the handler observes the app stopped and file sync drained (`not-stopped` otherwise), then relays the Git owner's patch from the base commit through committed and pending tracked changes. A changed submodule pointer is representable. If the owner cannot prove a lossless patch, including when a submodule contains edits or extra files, fail `unrepresentable`. Only untracked and ignored paths in the parent worktree go in `omitted`, a whole directory as one entry and the unchanged managed override not at all; `complete` means the list is empty.
- **Delivery.** An inspection identity that differs after the stream fails `unstable`. The client creates `--output` exclusively and owner-only, refuses an existing path, a symlinked final component, and a destination inside a project worktree that Git does not ignore, and never writes the payload to stdout or a result. Past `--max-size` it fails `too-large`. A failure leaves no file.

### 8.1 Handing work to an agent

A workspace is an environment, not a job: the plugin has no prompt, queue, or agent protocol. Work is submitted as a container task the project declares for its sandbox service, with typed inputs (§8.5.1 owns the syntax):

```yaml
tooling:
  agent-task:
    service: agent-coder            # the sandbox service (§24.3.2)
    flags:
      prompt: { required: true }
    cmd: agent-task                 # the project's program in the sandbox image; gets --prompt=<value>
```

```sh
lando workspace:run spike agent-task --input prompt='Fix the cart total' --format json
```

The command returns the task's exit code and bounded redacted output when it exits. It runs only in a running workspace whose root a person approved, and never prompts. An agent host collects changes with `workspace:export` after `workspace:stop`; a local native caller can also read the checkout `directory`.

## 9. Admission and lifecycle

### 9.1 Budget, claims, quota

- **Budget.** `workspace:budget` sets or shows it. Unset, it is half the detected logical CPUs (at least one) and half the detected physical memory; undetectable, admission is refused `budget-unknown`. A budget set below current claims only blocks new admissions.
- **Claim.** CLI and MCP parsing, frozen intent, its digest and peer frames preserve omission of each resource independently. At quote and first admission the target defaults absent CPU to `min(2, CPU budget)` and absent memory to `min(4GiB, memory budget)`, never to remaining capacity. Explicit values are never reduced. First admission fixes the claim; later starts reuse it.
- **Cost.** A workspace holds its claim from admission until proven stopped, and one unit of its offer's quota while it exists.
- A claim enforces nothing and sees no ordinary app or other process. A workspace observed running without a claim is given one; the installation reports `overcommitted` until it fits.

### 9.2 Placement

- Default `local`. A named alias means that machine or a refusal. `auto` is opt-in: `local`, then bound aliases in ascending order, first fit. Nothing moves a workspace.
- `quote` and `--dry-run` change nothing. A quote counts claims that reconciliation would release as `reclaimable` and answers `fits-after-reconcile`; claims held by an operation or use in progress are not reclaimable.
- The client may try another machine only after `undelivered`, a refused quote, or a `create` denied or refused in admission. Reconcile failures on other workspaces are receipt `warnings` only.
- `--wait` retries capacity checks in the foreground, holding no lock between attempts and promising no order. Each attempt is a new request; an unanswered mutation is never retried.

### 9.3 Ordering on the target

One kernel **operation lock** per `workspaceId` (§12.7): lifecycle requests, `export`, and `remove` take it exclusively; uses share it. Nobody waits for it, and nobody holds two.

1. **Reconcile.** Before a mutation, visit stale workspaces, taking each lock exclusively or skipping it. An app observed stopped (power loss, `lando stop`, `apps:poweroff`) releases its claim. One `running` past `expiresAt` is stopped and released once observed stopped.
2. **Own lock.** Held exclusively: `in-progress` for the same `requestId`, else `busy`. Held by uses: `busy`, naming their kinds. Free with an in-flight marker: the owner crashed; its request becomes a checkpoint and the workspace `partial`.
3. **Admit.** In one registry transition, replay a matching terminal outcome or check scope, offer, permissions, and the fence (Workspaces §5). Check name and quota only for a new workspace, budget only for a new claim. A current checkpoint continues with its existing generation, resources, and completed steps; refusal to resume preserves it. A stop never needs capacity. Record a new request's refusal or its digest, state, claim, generation, and in-flight marker before replying or acting.
4. **Work,** recording each completed step, then **settle** from observed state in one transition and clear the marker.

| State | Claim | Leaves by |
|---|---|---|
| `creating`, `starting` | held | `running`; `stopped` with reason; `partial` |
| `running` | held | `stopping` |
| `stopping` | held until proven stopped | `stopped`; `partial` |
| `stopped` | none | `starting`; `removing` |
| `removing` | none | removed; `partial` |
| `partial` | held unless the app is proven stopped | resume of the newest request; `stopping`; `removing` |

- **Failure.** A failed or cancelled create or start settles `stopped` and releases its claim only when the app is observed stopped; otherwise it leaves a checkpoint, `partial`, and the claim, with `workspace:stop` next.
- **Uses.** A use starts only on a `running` workspace and holds the shared lock, so reconcile skips the workspace and `stop` is `busy`. At least every 5 seconds it checks, and ends itself with `WorkspaceUseEndedError` when its offer is revoked, the app is observed not running, or, for a preview, `expiresAt` has passed. A dropped connection or interrupt ends it at once. Ending reaps its task, session, or tunnel. `offer:revoke --drain` waits up to 10 seconds for uses.
- **TTL.** `expiresAt` is set at each successful start from the stored or given `--ttl` and cleared at stop. It acts only in step 1 of a later mutating request; `status` only reports `expired`.
- Elapsed time, an unreachable machine, or a missing client frees, stops, and deletes nothing.
- **Stop** stops the whole app, drains file sync, and deletes nothing.

### 9.4 Remove

`workspace:remove` is a host CLI command, not a peer method; elsewhere it fails `not-host` with the target action. Every run, a repeat after `partial` included, does all of this under the exclusive operation lock, for whatever remains:

1. **Quiesced.** Observe the app stopped and file sync drained, else `not-stopped`.
2. **Guards.** Verify the Git pin and inspect. No flag overrides these refusals:
   - `main-checkout`, `dirty` (tracked changes), `untracked` (non-ignored untracked files or a changed managed override), or `unmerged` (workspace commits no other branch or remote-tracking ref contains).
   - `submodule` if any submodule at any depth is populated, its state cannot be verified, or worktree-owned submodule metadata remains. Even a clean checkout can have local commits in that metadata. Name the affected paths so the person can preserve the work. Never deinitialize or force removal. An uninitialized gitlink alone does not block removal.

   Refuse `ignored` for other ignored files in the parent worktree unless `--include-ignored` is set. That flag never authorizes deleting submodule contents or metadata.
3. **Consent.** `CommandConfirmation.require` names the volumes, the checkout, and, with `--include-ignored`, the ignored files by count and first entries.
4. **Delete.** Guarded destroy with the identity from step 2 repeats steps 1 and 2 under the root mutation lock immediately before deleting volumes and again before removing the worktree. A difference fails `changed` and deletes nothing further.
5. **Settle.** Record each finished step; a failure leaves `partial`. The branch is kept and returned.

The target then keeps, for the life of the installation, a tombstone: scope, `workspaceId`, and its request digests and outcomes. A request for that id answers `removed` and never recreates; the client drops its record on learning it.

## 10. State

Two buckets in the plugin `stateStore` (§12.7.3), each one file, advisory-locked, version 1, with declared transitions (§12.7), fail-closed on corruption and on a newer version.

| Bucket | Holds |
|---|---|
| `client` | Projects (`projectId` by canonical repository root); bindings by project and alias; workspaces with last observed info; stored requests (frozen intent, digest, delivery). |
| `target` | `installationId`; budget; offers; hosted workspaces (scope, name, root, Git pin, commit, branch, state, reason, generation, claim, sandbox, services, TTL, `expiresAt`, in-flight marker); request records (scope, `workspaceId`, `requestId`, digest, outcome or checkpoint); tombstones. |

Both roles use the one `installationId` in `target`. Records hold identifiers, digests, paths, and figures only: no secret, link, patch, task input, or output.

## 11. Errors

Tagged errors with `message`, `remediation`, and a closed `reason`; the receipt, when one exists, is `context.receipt`.

| Tag | Reasons |
|---|---|
| `WorkspaceUnavailableError` | `prerequisite-missing`, `disabled`, `preview-unavailable` |
| `WorkspaceMachineError` | `unknown-alias`, `not-bound`, `unreachable`, `host-unverified`, `host-key-changed`, `account-mismatch`, `installation-mismatch`, `command-missing`, `not-lando-v4`, `in-use`, `protocol`, `denied` (with the Workspaces §7.2 reason) |
| `WorkspaceAdmissionError` | `over-budget`, `budget-unknown`, `quota`, `no-candidate`, `wait-expired`, `busy`, `in-progress` |
| `WorkspaceSourceError` | `not-a-repository`, `commit-missing`, `source-dirty`, `app-plugins`, `git-redirected` |
| `WorkspaceRequestError` | `unknown-request`, `intent-changed`, `name-in-use`, `stale`, `removed` |
| `WorkspaceUncertainError` | `response-lost`, `timeout`, `outcome-unknown` |
| `WorkspaceNotStartedError` | `approval-required`, `start-failed`, `agent-not-permitted` |
| `WorkspaceNotFoundError` | `unknown` |
| `WorkspaceRunError` | `unknown-task`, `invalid-input`, `sensitive-input`, `host-task`, `destructive-task`, `unresolved-task`, `agent-not-permitted`, `not-running` |
| `WorkspaceUseEndedError` | `revoked`, `app-stopped`, `expired` |
| `WorkspaceExportError` | `not-stopped`, `too-large`, `unstable`, `unrepresentable`, `output-exists`, `output-unsafe`, `output-in-source`, `base-missing` |
| `WorkspaceRemoveRefusedError` | `not-host`, `not-stopped`, `dirty`, `untracked`, `ignored`, `unmerged`, `main-checkout`, `submodule`, `changed` |

Owner errors pass through unchanged, including `CommandConfirmationError`, `WorktreeEnvironmentError`, provider and readiness failures, `AgentProviderUnavailableError`, `TunnelVisibilityError`, `CommandStdioError`, and `StateStoreError`.

## 12. Conformance

Tests use doubles for SSH and the Workspaces §3.1 operations and MUST prove each row.

| Behavior | Scenario | Evidence |
|---|---|---|
| Cold path | Plugin unused; disabled | No module import or state; ids unknown |
| Bootstrap | Client command; peer `hello` from a home directory; remove by hosted id from an unrelated checkout | No provider on client; no cwd app required or evaluated; only the admitted root opens |
| Ownership | Non-bundled owner of a `workspace:*` id | Refused before import |
| Origin | SSH request claims `native` | Treated as `ssh` |
| Local | First create; first `--dry-run` | No offer or binding needed; dry run writes nothing and reads no project configuration |
| App plugins | `.lando/plugins` in offered checkout, pinned commit, or workspace root | `app-plugins` on every surface; never loaded; `stop` and `remove` work |
| Enrollment | `machine:add`; target later reinstalled | Label sent only after v4 `hello`; then `installation-mismatch` |
| Verification | Unknown host; changed key or account; no `lando`; non-v4 `lando` | The matching reason, before any project fact |
| Protocol | Second method, bad frame, missing `end`, digest mismatch | Abort; work reaped; no output file; only frames on stdout |
| Scope | Two clones on one offer; binding re-added; offer re-created | Mutually invisible on CLI and MCP; own workspaces relisted; `stale-offer` |
| Capacity | Race for the last CPUs, quota slot, or name; offer at quota | One winner; the loser gets figures; existing workspaces can stop, restart within budget, and resume without a second slot |
| Claim | Empty host budgeted at 1 CPU and 2 GiB; omitted flags vs explicit `--cpus 2` or `--memory 4GiB`; budget changed; memory undetectable | Omitted fits at 1 CPU and 2 GiB; either explicit request refused unshrunk; admitted claim unchanged; `budget-unknown` |
| Quote | Budget full of expired workspaces; reconcile stop fails | `fits-after-reconcile`, create succeeds; warning, no failover |
| Delivery | Failure before the method frame; dropped `create`; no record | `undelivered`; `response-lost`, machine fixed, `pending` row; stays `unknown` |
| Resume | HEAD moved; conflicting flag; settled; checkpoint; permission since revoked | Frozen intent; `intent-changed`; replay only; uncompleted steps only, one claim; denied |
| Fence | Late original after resume; late start after stop; late stop after start; superseded checkpoint | One outcome; `stale` for each of the rest |
| Status | Removed workspace under a deleted offer; other project asks | Answer from the record alone; `unknown` |
| Collision | Generated branch or worktree exists | `name-in-use` |
| Approval | New covered root; `--yes` or MCP; after `app:trust`; digest changed; nothing covered | `stopped`, no claim, guarded target action; no effect; starts; refused; starts unasked |
| Selection | `--agent` with a shared profile; `LANDO_PROFILES`; second sandbox; SSH without `agent` | Named sandbox and dependencies only; ignored; `agent-not-permitted` twice; `services` reported |
| Run policy | Host site, `lando:` step, destructive, unresolvable, sensitive input, undeclared, unselected sandbox, stopped target | Refused before execution; nothing started; no host-proxy |
| Run once | Interrupted run; nonzero exit | `outcome-unknown`, reaped, not rerun, no input stored; `LandoCommandError` with result |
| Handoff | Typed inputs under `--format json`; native, SSH, MCP | Exit code and output, no prompt; `directory` native only |
| Attach | Session | Bytes and resizes both ways, no SSH terminal, real exit code |
| Uses | TTL or `stop` during a use; revoke, outside stop, preview expiry, drop, interrupt | Kept running, `busy`; use ends, nothing left, no preview state |
| Lifecycle | Request during `creating`; crashed owner; `apps:poweroff`; idle expiry; failed start | `in-progress` or `busy`; `partial`; claim freed by next mutation, not `status`; stopped, not removed; `partial` with claim or `stopped` without |
| Revoke | Revoked offer; `--drain` | SSH `create`, `run` denied; `status`, `stop`, `export` served; failures listed |
| Git pin | Redirected `.git`, configuration, or backlink; configured hook, fsmonitor, filter, driver | `git-redirected`; never runs |
| Export | Over 512 KiB; over `--max-size`; not quiesced; bad destination; untracked or ignored files; change mid-stream | Byte-exact; `too-large`; `not-stopped`; refused; `omitted`, incomplete; `unstable`; no file on failure |
| Tracked changes | Binary, executable bit and submodule pointer changed; dirty nested submodule hidden by `ignore=all`; submodule edit during transfer | Applying the patch at the base reproduces all three; `unrepresentable` before transfer or `unstable` during it, no output file |
| Removal | Remote or MCP caller; not quiesced; each guard; ignored file; change after the answer; rerun after `partial` | Refused; guards refuse before question and deletion, `--yes` or not; `ignored` unless `--include-ignored`, then counted; `changed`; rechecks and asks again; branch kept |
| Submodule removal | Nested edits, untracked or ignored files hidden by `ignore=all`; clean populated checkout; metadata after deinit; initialization after consent | `submodule` before consent or volume deletion even with `--yes --include-ignored`; a later change stops deletion at the next guard |
| Unbinding | Records exist; `--yes` alone; `--forget-workspaces`; lost client | `in-use`; nothing forgotten; listed and dropped; host removes natively |
| MCP | Defaults; allowed create; `list` flags; `never` ids; sandbox bridge; `lando:` step | None; `auto` accepted; rejected; never admitted; absent; refused |
| State | Corrupt `target` bucket | Fails closed; nothing freed |

## 13. Non-goals

- Multi-user hosting, hostile-code isolation, or hard resource enforcement.
- Moving a workspace, automatic spill, fair queues, background expiry, or a fleet scheduler.
- Source, data, or secret synchronization; automatic fetch, push, merge, or patch apply.
- A remote shell, file transfer, port forward, public or detached preview, or remote removal.
- An agent prompt, job queue, or agent protocol.
- Projects with app-local plugins.
- A library API, Landofile key, or event family.
