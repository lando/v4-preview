# Lando v4: Workspaces

> **Normative companion** · [Index](./README.md) · not a numbered part, a work plan, or evidence of implementation.
> **Owns:** core Workspaces (`apps:workspace:*` commands, reserved `workspace:*` aliases, results, schemas, errors, peer protocol, placement, admission, Git transfer, and state). Other contracts stay with their owning sections. Sections here are cited as "Workspaces §n".

A **workspace** is one ordinary Git repository of its own, started from a commit of the project, plus the one ordinary Lando app that runs it, optionally with one named agent sandbox (§24.3). Workspaces runs several side by side, on this machine or on a spare machine the same developer trusts, accounts for and caps what each machine carries, moves commits over the peer connection, and recovers safely after dropped connections.

---

## 1. Happy path

```sh
# Local needs no setup. HEAD is clean and committed.
laptop$ lando workspace:create fix-cart --dry-run --machine auto    # fit, headroom, and reasons; writes nothing
laptop$ lando workspace:create fix-cart                              # copies the history it needs, starts app, prints directory
laptop$ lando workspace:exec fix-cart -- bun test                    # container-only argv exec; works on ordinary repos
laptop$ lando workspace:fetch fix-cart                               # brings its commits into refs/lando/workspaces/fix-cart-01jd8z4k
laptop$ lando workspace:stop fix-cart
laptop$ lando workspace:remove fix-cart                              # verifies stopped, clean, and preserved

# Spare machine, once, in a checkout you already trust there:
builder$ cd ~/code/shop && lando app:trust       # once if the project has §7.9 covered host exposures
builder$ lando workspace:offer shop --allow agent
# Laptop, once, in the same project (builder is already in your known_hosts):
laptop$ lando workspace:machine:add builder --ssh me@builder.lan --project shop

# Day-to-day remote workflow from laptop (no manual git push/fetch, no per-workspace SSH trust when §7.9 exposures match):
laptop$ lando workspace:create spike --machine builder --agent coder
#   → transfers missing commits over the peer pipe, inherits matching §7.9 exposure trust, claims capacity, starts app + sandbox
laptop$ lando workspace:run spike agent-task --input prompt='Fix the cart total'   # typed task handoff
laptop$ lando workspace:exec spike -- bun test                                     # container-only argv exec
laptop$ lando workspace:attach spike                                               # the sandbox (never falls back to host)
laptop$ lando workspace:status spike
laptop$ lando workspace:stop spike                                                 # keeps checkout, edits, and data
laptop$ lando workspace:fetch spike                                                # brings its commits into refs/lando/workspaces/spike-01jd8z4k
laptop$ lando workspace:remove spike                                               # verifies stopped, clean, zero untracked/ignored/submodules, and commits preserved locally
```

When a branch introduces host code (such as a `.lando.ts` layer or `:host` event), changes §7.9 covered host exposures, or targets an offer created with `--require-workspace-trust`, `create` retains the workspace `stopped (approval-required)`:

```sh
builder$ lando workspace:list --hosted
#   spike  ws_01JD8Z4K6M  stopped (approval-required)  ~/code/shop.workspaces/spike-01jd8z4k
builder$ lando workspace:status ws_01JD8Z4K6M   # verify the checkout before trusting it
builder$ (cd ~/code/shop.workspaces/spike-01jd8z4k && lando app:trust)
laptop$ lando workspace:start spike
```

For a stopped workspace with uncommitted tracked changes, `lando workspace:export spike --output ~/spike.patch` exports an exact-byte Git patch. For a trusted personal machine whose offer explicitly opts into `--allow host-session`, `lando workspace:attach spike --host` opens an interactive host session in the running workspace checkout so external coding harnesses work without requiring an `agent:` block.

Workspaces adds no Landofile or global-config key, and machine names, trust, budgets, and credentials MUST NOT enter a project file. The workspace gains the managed override §24.8 writes. The project's checkout is never edited, and its repository changes only when `fetch` adds commits under `refs/lando/workspaces/`.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Machine** | One Lando installation under one OS account, named by a client-side alias. Not a `RuntimeProvider` (§5). `local` and `auto` are reserved. |
| **Project** | One client clone: a random `projectId` the client mints per canonical repository root and never deletes. |
| **Offer** | A target-side record: one trusted checkout under a label, with a `generation` minted at creation, a workspace quota, transfer ceiling, trust-inheritance policy, and optional `agent`, `preview`, and `host-session` permissions. |
| **Scope** | `(client installationId, projectId)`, plus `(label, offer generation)` over SSH. Every target-side lookup is confined to one. |
| **Claim** | The CPU and memory a workspace holds against the installation's one budget while starting or running, enforced per container when the selected provider declares `deploy.resources`. |
| **Headroom** | Observed host available memory and CPU load sampled at quote and admission alongside the durable accounting budget. |
| **Use** | A `run`, `exec`, `attach`, `fetch`, or `preview` in progress. |
| **Origin** | How a request reached the target handler: `native` (in-process call from the same installation) or `ssh` (Workspaces §7.1). |

## 3. Ownership and boundaries

- **Core ownership (§1.3, §3.3).** Workspaces is owned by `@lando/engine` (placement, admission, resource ceilings, peer protocol, Git bundle/patch transfer, recovery, and state) and `@lando/core` (built-in `apps:workspace:*` commands with reserved `workspace:*` top-level aliases, SSH transport wiring, and MCP projection). Public schemas and tagged errors live in `@lando/sdk/schema` and `@lando/sdk/errors`. Workspaces is not a plugin, adds no `workspaces:` contribution family, no new app kind, no new `RuntimeProvider`, no lifecycle event family (§3.5), and no library facade until §16 adopts one.
- **Pluggable seams stay pluggable (§4).** Runtime execution uses `RuntimeProvider` (§5), `--agent <sandbox>` uses `AgentProvider` (§24.3) with no agent vendor named in core, and `preview` uses `TunnelService` (§10.2.2).
- **Cold path (§2.1, §3.2).** Every `apps:workspace:*` command registers statically in §8.2 with `bootstrap: "minimal"` and loads its handler module lazily on invocation, targeted help, or MCP schema build for an explicitly allowed tool. When unused, Workspaces costs zero module imports, state reads, processes, or files.
- **Direct in-process native dispatch.** Local and host-native operations call the engine's workspace target service directly in-process with typed native provenance (`origin: "native"`, surface, and canonical repository root). No CLI self-invocation is used. `apps:workspace:peer` always constructs `origin: "ssh"` unconditionally; no frame, environment variable, or input can claim `native`.
- **No host daemon, listener, scheduler, or queue (§14.2).** Every effect runs inside one foreground command or SSH peer connection.
- **No app-local discovery.** `workspace` and `workspace:*` are reserved outright in §8.1.2 and route before app discovery, command-index reads, or Landofile reads. Host MCP dispatches `apps:workspace:*` tools on the minimal tier without leasing an app contribution generation (§10.14). Every exact-root operation Workspaces opens runs with app-local plugin discovery disabled.

### 3.1 Composed internal capabilities

Workspaces composes existing core and engine primitives directly (`@lando/state-store`, `@lando/git`, `@lando/paths`, `@lando/redaction`, `ProcessRunner`, §6.15 exact-root app lifecycle, §7.9 host-approval inventory/digests, and §5.4 `deploy.resources`). It adds no artificial plugin-only SDK seams.

Where a composed capability is not yet built or an optional provider is absent, a command that depends on it MUST fail before any mutation with `WorkspaceUnavailableError` (`prerequisite-missing`), `WorkspacePreviewError` (`preview-unavailable`), or the owner's unavailable error (`AgentProviderUnavailableError`):

| Capability | Owner | Required for |
|---|---|---|
| Isolated app setup and managed override in a new root, with no `.lando.ts` evaluation before §7.9 approval, and never-forced guarded `destroy` (verifying stopped app, drained sync, and exact inspection identity under the §6.15 root mutation lock before deleting volumes and again before deleting the folder). | §24.8, §6.15 (`@lando/engine`) | `create`, `remove` |
| Workspace repository creation, inert pinned `@lando/git` inspection, quarantined `transfer.fsckObjects=true` / `index-pack --strict` Git bundle verification and creation/import, and byte-exact patch generation (hooks, fsmonitor, filters, drivers, and helpers disabled; recursive populated-submodule and metadata verification). | §3.3 (`@lando/git`) | `create`, `fetch`, `export`, `remove` |
| Exact-root user-app lifecycle options: per-container `deploy.resources` ceiling (applied only after `ensureReady` observes live `deploy.resources` support, without polluting the ordinary `app-plan` cache), detached start of named services without profile activation and with the §10.10.1 host-proxy overlay suppressed, whole-app stop with sync drain, observed state, supervised container `exec`, and compiled tooling preflight/run without starting services. | §5.3, §5.4, §6.15, §8.6, §10.10.1 (`@lando/engine`) | `create`, `start`, `stop`, `run`, `exec`, reconcile |
| Named sandbox resolution and PTY attach (`AgentProvider`). | §24.3 (`@lando/engine` + plugin) | `--agent`, sandbox `attach` only (ordinary workspaces and `exec` do not require it) |
| Private owning-identity tunnel scoped to the foreground command (`TunnelService`). | §10.2.2 (`@lando/engine` + plugin) | `preview` only |

**Bootstrap (§3.2).** Every `apps:workspace:*` command declares `bootstrap: "minimal"`. Client commands never load a provider. `apps:workspace:peer` completes `hello` outside any checkout. Only after admission may target handlers or native `remove` open an exact-root operation, using the recorded root or verified native repository root, never the caller's working directory.

## 4. Commands

This table is the single owner of the Workspaces command surface, mirrored in §8.2. Every non-hidden command registers `topLevelAlias: true` (`workspace:*`), and `workspace` / `workspace:*` are reserved outright in §8.1.2. Every command honors `--format json` (§8.11). `<ws>` is a workspace name in the current project or a `workspaceId`. On `start`, `stop`, and `remove`, `[ws]` MAY be omitted when `--request <id>` is supplied.

| Canonical id | Default alias | Inputs and defaults | Success result | MCP |
|---|---|---|---|---|
| `apps:workspace:create` | `workspace:create` | `[name]` (client-generated default), `--machine local\|<alias>\|auto` (default `local`), `--ref <commit-ish>` (default `HEAD`), `--no-transfer`, `--max-transfer <size>` (default `32MiB`, max `256MiB`), `--agent <sandbox>`, optional `--cpus <n>` and `--memory <size>` (target defaults, Workspaces §9.1), `--ttl <duration>`, `--wait <duration>` (default `0`, max `10m`), `--dry-run`, `--request <id>` | `WorkspaceReceipt`; with `--dry-run`, `WorkspacePlacement` | explicit |
| `apps:workspace:list` | `workspace:list` | `--all` (every project), `--hosted` (workspaces this installation hosts), `--machine <alias>` (refresh from that machine) | `{ workspaces: WorkspaceInfo[] }` | explicit; recorded only |
| `apps:workspace:status` | `workspace:status` | `<ws>` | `WorkspaceStatus`, refreshed | explicit |
| `apps:workspace:start` | `workspace:start` | `[ws]`, `--ttl`, `--wait`, `--request` | `WorkspaceReceipt` | explicit |
| `apps:workspace:stop` | `workspace:stop` | `[ws]`, `--request` | `WorkspaceReceipt` | explicit |
| `apps:workspace:run` | `workspace:run` | `<ws> <task>`, repeatable `--input <key>=<value>` | `WorkspaceRunResult` (`workspaceId`, `task`, `exitCode`); bounded redacted output in the §8.11.1 envelope | explicit |
| `apps:workspace:exec` | `workspace:exec` | `<ws>`, optional `--service <name>` / `-s`, `--no-interactive`, `-- <cmd...>` (container-only argv) | `WorkspaceExecResult` (`workspaceId`, `service`, `exitCode`); bounded redacted output in the §8.11.1 envelope | explicit (non-interactive only) |
| `apps:workspace:attach` | `workspace:attach` | `<ws>`, optional `--host` (requires offer `--allow host-session` over SSH) | interactive; `{ workspaceId, target: "sandbox" \| "host", sandbox?, exitCode }` | never |
| `apps:workspace:fetch` | `workspace:fetch` | `<ws>`, `--max-size <size>` (SSH only; default `32MiB`, max `256MiB`) | `WorkspaceFetch` | explicit |
| `apps:workspace:export` | `workspace:export` | `<ws>`, required `--output <file>`, `--max-size <size>` (default `8MiB`, max `32MiB`) | `WorkspaceExport` | never |
| `apps:workspace:preview` | `workspace:preview` | `<ws>`, `--provider <id>`; interactive foreground until interrupted | `{ workspaceId, provider, visibility: "private", ended }` | never |
| `apps:workspace:remove` | `workspace:remove` | `[ws]`, `--include-ignored` (host-only), `--yes`, `--request <id>` | `WorkspaceRemoveResult` (`workspaceId`, `ref?`, `removed: string[]`, `receipt?`) | never |
| `apps:workspace:budget` | `workspace:budget` | `--cpus <n>`, `--memory <size>` (no flags: show) | `{ budget, source, claimed, overcommitted, headroom }` | never |
| `apps:workspace:offer` | `workspace:offer` | `<label>`, `--max-workspaces <n>` (default `4`), `--max-transfer <size>` (default `32MiB`, max `256MiB`), `--allow <agent,preview,host-session>`, `--require-workspace-trust` | `WorkspaceOffer` | never |
| `apps:workspace:offer:list` | `workspace:offer:list` | none | `{ offers: WorkspaceOffer[] }` | never |
| `apps:workspace:offer:revoke` | `workspace:offer:revoke` | `<label>`, `--drain` | `{ label, state, stopped: string[], failed: string[] }` | never |
| `apps:workspace:machine:add` | `workspace:machine:add` | `<alias>`, `--ssh <user>@<host>[:<port>]`, `--project <label>` | `WorkspaceMachine` | never |
| `apps:workspace:machine:list` | `workspace:machine:list` | none | `{ machines: WorkspaceMachine[] }` | never |
| `apps:workspace:machine:remove` | `workspace:machine:remove` | `<alias>`, `--forget-workspaces`, `--yes` | `{ alias, forgotten: string[] }` | never |
| `apps:workspace:peer` (hidden) | none | positional `<request>` and `<response>`, each only `-` (`stdio: "stdin"`, `"stdout"`, §8.3) | protocol frames on stdout; envelope on stderr | never |

- **Units.** `--cpus` is a positive decimal with at most three places. Sizes are positive integers with `MiB` or `GiB`; a claim is at least `256MiB`. Durations take `s`, `m`, `h`, or `d`; `--ttl` is positive, and `--wait 0` makes one attempt.
- **Inputs.** Only `apps:workspace:exec` takes a `-- <cmd...>` container argv tail after its leading `<ws>` positional (§8.3). No command accepts a host shell string, target path, environment variable, or credential.
- **Destructive policy (§8.3.1).** `apps:workspace:remove` and `apps:workspace:machine:remove` are `when-needed`; every other id declares `destructive: false` and no `yes`. `--yes` never implies the scope flags `--include-ignored` and `--forget-workspaces`. Confirmation runs locally on the client; consent never crosses the peer protocol, and host-only destructive overrides (`--include-ignored`) never cross the peer protocol.
- Without a terminal, under `--format json`, or under MCP, nothing prompts; a missing decision is a tagged failure naming the flag or the human step. `attach` (`WorkspaceExecError` `non-interactive`) and `preview` (`WorkspacePreviewError` `non-interactive`) require an interactive terminal and refuse non-interactive or `--format json` invocations.
- **MCP (§10.14).** Nothing is default-allowed. `explicit` ids need `mcp.allow` or `--allow` on host MCP; `never` ids are rejected by `mcp.allow` and `--allow`. Host MCP dispatches `apps:workspace:*` on the minimal tier without leasing an app contribution generation and omits `appPath`. Lookups are confined to the session directory's `projectId`: a foreign `workspaceId` or `request` answers `unknown`, `apps:workspace:list` rejects `all`, `hosted`, and `machine`, `apps:workspace:exec` runs non-interactively with closed stdin, and no result names another project's workspace or a host directory. Every `apps:workspace:*` id is excluded from sandbox MCP bridges, event `lando:` steps (§8.5.2.1), host-proxy, and template steps.
- **Failures.** A request that does not fully succeed fails with a tagged error; what is known travels as `error.context.receipt` (§8.11.1). `apps:workspace:run`, `apps:workspace:exec`, and `apps:workspace:attach` exit with the process's real exit code, a nonzero one as `LandoCommandError` plus the typed result (§8.3). Interruption stays cancellation.

## 5. Receipts and recovery

| Schema | Fields |
|---|---|
| `WorkspaceReceipt` | `requestId`, `workspaceId`, `method` (`create \| start \| stop \| remove`), `delivery` (`settled \| unfinished \| unknown \| undelivered`), `machine?` (`alias`, `installationId`), `placement?`, `workspace?`, `completed?`, `warnings?` (reconcile failures), `next` (`WorkspaceAction[]`) |
| `WorkspacePlacement` | `mode` (`local \| named \| auto`), `chosen?`, `candidates[]`: `machine`, `verdict` (`fits \| fits-after-reconcile \| refused \| unreachable`), `reason`, and when the machine answered `budget`, `claimed`, `reclaimable`, `requested`, `headroom?` |
| `WorkspaceHeadroom` | `availableMemoryBytes?`, `effectiveAvailableMemoryBytes?`, `detectedMemoryBytes?`, `detectedCpus?`, `loadAverage1m?` |
| `WorkspaceClaim` | `cpus`, `memoryBytes`, `enforcement` (`pending \| per-container \| advisory`), `enforcementReason?` (`provider-unsupported`) |
| `WorkspaceInfo` | `workspaceId`, `name`, `project`, `machine`, `state` (Workspaces §9.3, or `pending` before any machine reported it), `reason?`, `trust?` (`none-required \| inherited \| workspace-approved \| approval-required`), `generation?`, `commit`, `headCommit?`, `branch?`, `sandbox?`, `services?` (the set the last start selected), `claim?` (`WorkspaceClaim`), `routes?`, `expiresAt?`, `expired`, `uses?` (counts by kind), `pending?` (`requestId`, `method`), `observedAt?`, `fresh`, `directory?` |
| `WorkspaceStatus` | `workspaceId`, `workspace?`, `pending?` (`requestId`, `method`, `delivery`, `outcome?`, `completed?`), `next` |
| `WorkspaceMachine` | `alias`, `installationId`, `label`, last known `budget?`, `claimed?`, `headroom?`, `observedAt?`; no SSH details or target paths |
| `WorkspaceOffer` | `label`, `generation`, `state`, `maxWorkspaces`, `maxTransferBytes`, `hostedCount`, `allow`, `requireWorkspaceTrust`; no checkout path |
| `WorkspaceFetch` | `workspaceId`, `baseCommit`, `headCommit`, `commits`, `ref`, `bytes?`, `sha256?`, `dirty?`, `omitted?` (`path`, `reason`: `untracked \| ignored`) |
| `WorkspaceExport` | `path`, `sha256`, `baseCommit`, `headCommit`, `bytes`, `complete`, `omitted[]` (`path`, `reason`: `untracked \| ignored`) |
| `WorkspaceAction` | `id` (a canonical command id), `args`, `flags`, `on` (`client \| target`), `reason` |

- A field is present only when known. `fresh: false` marks recorded state as of `observedAt`. `directory` appears only in native CLI results on the hosting installation, never over SSH or MCP.
- `next` names commands the caller may already invoke, with literal inputs and no path, host, or secret. `on: "target"` is a step for a person at that machine.
- **Stored requests.** Before dispatch the client stores each `create`, `start`, `stop`, and `remove` as frozen intent under its `requestId`: method, machine, scope (including offer label and generation when bound), name, resolved `commit` plus `--no-transfer` and `--max-transfer` (for `create`), verified `preservedCommit` (for remote `remove` when present), agent, explicit CPU and memory, TTL, the workspace `generation` it last observed, and a digest. `apps:workspace:list` shows every unsettled request, as a `pending` row when no machine has reported the workspace. `run` and `exec` store only an audit digest (never command output or secret values) and are never resumed or rerun: unanswered, they fail `outcome-unknown`.
- **Delivery.**

  | Value | Meaning | Resume |
  |---|---|---|
  | `settled` | The target recorded a terminal outcome: success, or a failure that left the workspace settled. | Replays it; nothing runs again, even if the original arrives later. |
  | `unfinished` | The target recorded a checkpoint of `completed` steps: a step failed or the owner crashed. | Runs only the uncompleted steps. |
  | `unknown` | No answer. A target with no record proves nothing; the original may still arrive. | Sends the frozen request to the same machine. |
  | `undelivered` | The connection or `hello` failed before the method frame was written. | A new request, on any machine. |

- **Resume.** `--request <id>` resends the frozen request under its stored scope. An unknown id fails `unknown-request`, a different digest `intent-changed`, and a new create that reuses an active or pending workspace name in the same project (on any machine) fails `name-in-use`. Before continuing unfinished work the target rechecks authority, permissions, approval, guards, and locks. It verifies the effects of an interrupted step against the recorded operation identity: for a crashed `create` checkpoint, it MAY continue with the folder at the workspace's path only when that folder records this creation's own token (Workspaces §8), and never adopts one that does not; if it cannot prove whether a step completed cleanly, it stays `partial` rather than repeating the effect or adopting an unverified resource.
- **Fence.** Each accepted `create`, `start`, `stop`, and `remove` increments the workspace `generation`, a stop of a stopped workspace included. A first-seen request whose observed generation is not current is `stale`, and so is the resume of a checkpoint that a later request superseded: a late start never follows a newer stop, nor a late stop a newer start. The remedy is `workspace:status`, then a new request; a host-native request reads the current generation itself.
- **Status.** `workspace:status` asks the same machine about the workspace and any pending request. The target answers `(workspaceId, requestId)` under the stored scope from the record or tombstone alone, before checking the current offer. Removal supersedes every earlier outcome. Only a caller still entitled to `status` gets a fresh observation of the workspace. The client saves the observed generation, `headCommit`, and delivery; the target neither reconciles nor writes.

Excerpt of a failed `lando workspace:create spike --machine auto --agent coder` (memory figures and envelope tail elided):

```json
{
  "apiVersion": "v4", "command": "apps:workspace:create", "ok": false,
  "error": {
    "_tag": "WorkspaceUncertainError", "reason": "response-lost",
    "message": "No answer came back from builder. The request may or may not have arrived.",
    "remediation": "Check the workspace's status, then resume the same request on builder. Do not create it elsewhere.",
    "context": { "receipt": {
      "requestId": "req_01JD8Z4K7Q", "workspaceId": "ws_01JD8Z4K6M", "method": "create", "delivery": "unknown",
      "machine": { "alias": "builder", "installationId": "inst_7c1e52" },
      "placement": { "mode": "auto", "chosen": "builder", "candidates": [
        { "machine": "local", "verdict": "refused", "reason": "host-pressure",
          "budget": { "cpus": 4 }, "claimed": { "cpus": 0 }, "reclaimable": { "cpus": 0 }, "requested": { "cpus": 2 } },
        { "machine": "builder", "verdict": "fits", "reason": "first-fit",
          "budget": { "cpus": 8 }, "claimed": { "cpus": 2 }, "reclaimable": { "cpus": 0 }, "requested": { "cpus": 2 } } ] },
      "next": [
        { "id": "apps:workspace:status", "args": { "workspace": "ws_01JD8Z4K6M" }, "flags": {}, "on": "client", "reason": "learn-outcome" },
        { "id": "apps:workspace:create", "args": {}, "flags": { "request": "req_01JD8Z4K7Q" }, "on": "client", "reason": "resume-same-machine" } ] } }
  }
}
```

## 6. Enrollment and consent

- **Identity.** An installation mints a random `installationId` on its first state-writing `apps:workspace:*` command; a dry run or quote before that uses an ephemeral one and writes nothing. Authority on a target is the authenticated OS account; ids and scope keep clients and clones apart and do not defend against that account.
- **No project code before admission.** Dispatch, bootstrap, and admission of an `apps:workspace:*` command MUST NOT evaluate a TypeScript Landofile layer, project script, or app-local plugin. Project configuration loads only in an admitted operation, through exact-root operations and under §7.9.
- **No app-local plugins.** `<root>/.lando/plugins` is host code that §7.9 does not cover (§9.3). Offer refuses a checkout that contains it, create refuses a pinned commit whose tree contains it before any workspace folder exists, and `start`, `run`, `exec`, `attach`, and `preview` refuse a workspace root that contains it: `app-plugins`, on every origin and surface. Every exact-root operation runs with app-local discovery off.
- **Offer.** Runs in the main worktree of an existing user-app repository (else `not-main-worktree` or `not-an-app`, and refuses an active duplicate label with `offer-exists`). It records the canonical root and native directory identity, label, a new generation, quota, transfer ceiling, trust-inheritance policy, and permissions, and prints the effective budget and headroom. It MUST NOT edit project files, change SSH configuration, fetch, or contact a provider. It states clearly:
  - that workspaces are created with Git hooks, filters, and fsmonitor disabled,
  - whether matching §7.9 host-exposure approvals on this base checkout apply to derived workspaces (unless `--require-workspace-trust` is set), and
  - if `--allow host-session` is set, that authorized clients may start interactive host shells under this OS account inside offered workspace directories.
- **Revocation.** `workspace:offer:revoke <label>` (failing `unknown-offer` if absent) denies SSH `create`, `start`, `run`, `exec`, `attach`, and `preview` and ends open uses (Workspaces §9.3); `status`, `list`, `stop`, `fetch`, `export`, and clean preserved `remove` keep working so clients can retrieve commits and retire workspaces cleanly. `--drain` also stops each running workspace and lists failures. Nothing is deleted; the offer record goes with its last hosted workspace (tombstones stay), and a later offer of the label gets a new generation.
- **Binding.** The host MUST already verify under the user's `known_hosts` with strict checking (§10.4); Workspaces never adds a host key. `workspace:machine:add` connects with no recorded pins, completes `hello`, then sends an `offer` lookup carrying only the label. It records alias, user, host, port, the verified host key, the `installationId` and user-data-root identity from `hello`, the label, and the generation returned. If `<alias>` already exists and client records point at it, `machine:add` MAY update the binding only when `installationId` and user-data-root identity match (retaining each existing workspace's own recorded `(label, offerGeneration)` so draining workspaces stay reachable for `status`, `stop`, `fetch`, and `remove`); a differing installation fails `in-use` directing the user to `workspace:machine:remove`. A project's facts go only to machines bound to it.
- **Local.** `local` needs no offer, binding, or label and has no quota or permission list.
- **Unbinding.** `workspace:machine:remove` deletes a binding after its confirmation and refuses `in-use` while client records point at it. `--forget-workspaces` also drops those records, named in the confirmation and result; the target is untouched. `workspace:list --machine <alias>` on a re-added binding recovers hosted workspaces. Only the hosting machine's native CLI can use `status`, `stop`, `fetch`, `export`, and `remove` by hosted `workspaceId` outside the original scope.

## 7. Trust and transport

The trust model is one developer's own machines and accounts, with no isolation promise beyond §24.3 sandboxes and §6.2.8 egress.

### 7.1 Origin and protocol

- **Origin.** A request is `native` only when the engine target service is invoked directly in-process by the same installation's CLI or MCP handler, supplying typed native provenance (`surface`, canonical repository root). The SSH handler (`apps:workspace:peer`) ALWAYS constructs `origin: "ssh"` unconditionally; origin is never read from a frame, environment variable, working directory, or input.
- **SSH.** The client runs `ssh` with no terminal and the fixed remote command `lando apps:workspace:peer - - --format json`; no caller input reaches the remote command. `lando` (§17.7) MUST resolve on the PATH the target account gets for a non-interactive SSH command. The envelope and rendering go to stderr (§8.11.3), which the client reads bounded and redacted as diagnostics.
- The connection MUST use the user's `known_hosts` with strict checking, pin the recorded host key and user once a binding exists, and disable agent, X11, and port forwarding, local commands, and environment sending whatever the user's SSH configuration says (§9.5.1, §10.4).
- **Exchange.** One connection carries one `hello` request and response, then one method exchange. Control frames are length-prefixed, versioned JSON decoded by schema, at most 512 KiB each.
- **Streams.**
  - `create` transfer: when the target lacks `commit` and the client permits transfer, the target replies with `need-objects` (`have` OIDs, at most 64, and `maxBundleBytes`); on the same connection the client streams exact-byte Git bundle data frames (`<= 64 KiB`) closed by `end { ok: true, bytes, sha256 }` (or `end { ok: false, error }` on client abort), and the target then sends the final `create` response. It can send `need-objects` a second time, with no `have`, when the first bundle proves `base-missing` (§8); a third is never sent.
  - `fetch` and `export`: after its response (unless `fetch` has `commits: 0` with zero transfer), the target streams exact-byte bundle or patch data frames (`<= 64 KiB`), closed by `end { ok: true, bytes, sha256 }` or `end { ok: false, error }` (carrying late tagged errors such as `unstable` or `too-large`).
  - `attach` and interactive `exec`: bidirectional data and resize frames, closed by `exit` with the exit code.
  - `preview`: holds the connection and closes with `end` and a reason.
  - `run` and non-interactive `exec`: non-interactive `exec` MAY stream piped stdin frames from the CLI until EOF (closed stdin under `--format json` and MCP); both return bounded redacted output in their response, truncated with a flag. Raw task output, bundles, and patches never enter a control frame, result, or log.
- **Abort.** A malformed, oversized, out-of-sequence, or unknown-version frame, a missing `end` or `exit`, a digest mismatch, or a dropped connection aborts the exchange: the handler reaps its task, session, or tunnel (never a detached app) and deletes any staged bundle upload; the client deletes any partial export or staged fetch bundle; request records stay.
- Closed methods: `hello`, `offer`, `quote`, `create`, `status`, `list`, `start`, `stop`, `run`, `exec`, `attach`, `fetch`, `export`, `preview`, `remove`. None takes a target path; a workspace is addressed only by id.
- The peer handler runs outside every app root and reaches a checkout only through its recorded root.

### 7.2 Remote checks

For `ssh` origin, in order:

1. **Transport.** SSH verifies host key and account. A remote shell that cannot find `lando` fails `command-missing`.
2. **`hello`** carries only the protocol version and client `installationId`. The response MUST be a valid frame naming Lando API `v4`, a supported protocol version, and the target's `installationId` and user-data-root identity; anything else, such as another program named `lando`, fails `not-lando-v4`. Both failures name §17.7 and the SSH PATH.
3. **Pins.** With a binding, an `installationId` or root that differs from the recorded one fails `installation-mismatch`.
4. **Method frame.** Enrollment sends only the label for `offer`. Every other method sends `projectId`, label, and offer generation.
5. **Target, before reading project files.** Enrollment returns the active offer for that label. For other methods:
   - First answer recorded outcomes or tombstones per Workspaces §5 (so `status` and resumed `remove` succeed even after a revoked offer drops with its last workspace).
   - Next verify offer generation and workspace scope.
   - If the offer is `revoked`, allow only `status`, `list`, `stop`, `fetch`, `export`, and clean preserved `remove` within scope; deny `create`, `start`, `run`, `exec`, `attach`, and `preview` with `revoked`.
   - On an active offer, verify method permissions (`agent`, `preview`, `host-session`).

A failed target check answers `WorkspaceMachineError` (`denied`) with one closed reason and no project detail: `unsupported-version`, `not-offered`, `stale-offer`, `revoked`, `not-permitted`, `unknown-workspace`. The client never repairs a binding; the remedy is `workspace:machine:add` again.

### 7.3 Authority that does not travel

- **§7.9 approval and digest-matched host-exposure inheritance.** The target checks the workspace root before `start`, `run`, `exec`, `attach`, and `preview` (and the base checkout before reading any base config). The §7.9 read-only inventory MUST report `completeness === "complete"` with zero `unresolved` findings before either `none-required` or `inherited` may pass; an incomplete inventory ALWAYS fails `approval-required` (§7.9). Approval is satisfied when **either**:
  1. The workspace root itself holds an active §7.9 `HostApproval` for every covered item in its current snapshot (`trust: "workspace-approved"`), **or**
  2. The workspace inventory is complete with zero §7.9 covered items (`trust: "none-required"`), **or**
  3. **Digest-matched host-exposure inheritance (`trust: "inherited"`):** ALL of the following hold simultaneously at admission:
     - Inheritance is enabled (always for `local`; on an offer unless `--require-workspace-trust` was set).
     - Neither the base checkout nor the workspace root contains `.lando/plugins`.
     - The base checkout's recorded native directory identity and the workspace's Git pin both verify, and this installation's `target.json` records that it created that folder, by scope and `workspaceId`, from this base checkout. No container mounts that record, so it is the proof; nothing in either repository is.
     - Both the workspace inventory and the base checkout's current inventory are complete with zero `unresolved` findings.
     - The workspace has **zero §7.9 host-code items** (no TypeScript Landofile layer `.lando.ts`, no `.lando/scripts/*`, no `:host` tooling/events/readiness/dynamic vars, no covered `lando:` event steps) and **zero remote Git-include host credential items**. Host code and Git-include credentials are NEVER inherited by a workspace.
     - Every §7.9 **host-exposure** item of the workspace snapshot (including the complete effective `agent.sandboxes.*` posture, app and sibling `egress` policies, `egress.allowPrivateCidrs`, `egress.credentials`, external bind mounts and secret files resolved to physical paths, container security settings, and host agent forwarding) has an identical covered-content digest (and identical resolved physical target for external paths) present in **both** the base checkout's **current** covered host-exposure snapshot **and** an active `host-approvals` record for the base checkout's canonical root (preventing resurrection of historical digests the base checkout no longer declares). For `agent.sandboxes.*` `route`, the posture digest covers the authored `route` (or `"default"` when omitted) and ignores `<app>`-substituted default hostnames and §24.8's deterministic worktree route suffix (§7.9).

  Inherited approval is NEVER copied into `host-approvals` for the workspace root; it is rechecked dynamically on every `start`, `run`, `exec`, `attach`, and `preview`, and during the 5-second active use check (Workspaces §9.3), so `lando app:trust --revoke` in the base checkout immediately revokes inherited approval and ends active uses. On `approval-required`, direct the person to `workspace:status <workspaceId>` on the host from outside the workspace. Only native host status may suggest `lando app:trust` in the reported directory, after verifying the Git pin, stopped app, drained sync, and absence of `.lando/plugins`, warning the person to keep writers stopped and review the requested access (`app:trust` itself discovers app-local plugins).
- **Start.** Only `create` (when immediately startable) and `start` start app services; no other method starts anything. The handler starts the app's unprofiled services and, with `--agent`, that sandbox service with its required dependencies, by service name. It activates no profile, ignores `LANDO_PROFILES`, and suppresses the §10.10.1 host-proxy overlay on workspace containers. Before starting it refuses `agent-not-permitted` when the effective service set holds a sandbox service other than the recorded one, or any sandbox service over SSH without `agent` in the offer. The set is reported as `services`.
- `quote` and `--dry-run` never read the pinned commit's configuration.
- **Run.** `apps:workspace:run` accepts only a tooling task declared in the workspace app's Landofile, with inputs bound by name through its schema (§8.5.1). Preflight rechecks §7.9 approval (`approval-required`), inspects the compiled program including referenced tasks, hooks, and fired events, and refuses before anything runs: `host-task` for a `:host` site or a `lando:` step, `destructive-task`, `unresolved-task`, `sensitive-input` for a task that declares one, and `agent-not-permitted` for a site in a sandbox service the start gate would not have selected, even one running out of band. At dispatch every target service MUST be observed running, else `not-running`. Cancellation or a dropped connection reaps the task.
- **Exec.** `apps:workspace:exec` runs an argv-precise command inside one running container of the workspace through the runtime's supervised exec (§5.3), never through a host shell. `--service <name>` selects the target service (defaulting to the workspace's recorded `--agent` sandbox service when present, else the app's §6.2.5 primary service; if the app has no primary service, fail `no-primary-service` naming the running services). It rechecks §7.9 approval (`approval-required`), and MUST refuse `:host` (`host-exec-forbidden`), any sandbox service the start gate would not have selected (`agent-not-permitted`), an unknown service (`unknown-service`), or a service not observed running (`not-running`). It never starts services. A PTY is allocated only when CLI stdin and stdout are a TTY and neither `--format json` nor `--no-interactive` is set; non-interactive CLI forwards piped stdin until EOF, while `--format json` and MCP run with closed stdin. Cancellation or a dropped connection reaps the container process.
- **Attach.** `apps:workspace:attach` requires an interactive terminal (`non-interactive` otherwise, `never` in MCP) and rechecks §7.9 approval (`approval-required`). Without `--host`, it enters ONLY the recorded §24.3 sandbox service and NEVER falls back to a host shell (if the workspace has no `--agent` sandbox, fail `no-sandbox` directing the caller to `workspace:exec` or, when offered, `--host`). With `--host`, it starts an interactive shell under the target OS account in the verified workspace checkout directory ONLY on a `running` workspace (so the session runs within an admitted claim), with Git pin verified and `.lando/plugins` absent, and over SSH ONLY when the active offer includes `host-session` in `allow` (else `WorkspaceMachineError` `denied: not-permitted`). Cancellation, disconnect, app stop, approval revocation, or offer revocation reaps the session and its process group.
- Secret references resolve on the machine that runs the app (§9.5.1); a missing one is reported by reference id.
- **Preview.** Requires an interactive terminal (`WorkspacePreviewError` `non-interactive` otherwise, `never` in MCP), requires a `running` workspace (`WorkspacePreviewError` `not-running`), rechecks §7.9 approval (`WorkspacePreviewError` `approval-required`), and over SSH needs `preview` in the offer. The handler opens one `private`, owning-identity tunnel to the workspace's primary route as a sensitive target (§10.2.2, §24.6), using `--provider` or the sole private-capable provider (else `WorkspacePreviewError` `preview-unavailable`), and owns it for the life of the command; nothing is recorded. The link travels in a display-only field outside the result schema, reaches only the interactive human renderer, and MUST NOT enter a result, state, event, or log.

## 8. Source, checkout, and handoff

- **Source and outbound transfer.** The client resolves `--ref` once to a full commit OID (`commit`). With no `--ref`, tracked changes or untracked files in the client checkout fail `source-dirty`; an explicit `--ref` means that commit only.
  - If the target's offered repository already contains `commit`, zero objects are transferred.
  - If the target lacks `commit` and `--no-transfer` is set, fail `commit-missing`.
  - Otherwise, BEFORE entering §9.3 step 3 `Admit` (so a client refusal or dropped upload never leaves a stuck claim or quota slot), the target first checks `target.json` for a recorded terminal outcome, tombstone, or matching unfinished `create` checkpoint for `(scope, requestId, digest)`: a terminal outcome or tombstone replays immediately without requesting objects; a matching unfinished `create` checkpoint whose `commit` is still absent from the offer repository skips new-workspace `name`, `quota`, `budget`, and `headroom` pre-checks (already reserved by that checkpoint) and proceeds to `need-objects`; a first-seen `create` pre-checks offer, permissions, name, quota, budget, and effective headroom, then replies `need-objects` with up to 64 `have` commit OIDs (OIDs only, no ref names or paths) and `maxBundleBytes = min(offer.maxTransferBytes, client.maxTransferBytes)`. The client builds a minimal Git bundle for `commit` excluding known `have` commits (hooks/filters/drivers disabled), checks `maxBundleBytes` (`too-large` before streaming), and streams it over the connection with SHA-256. An offer repository that is a shallow or partial clone can hold a `have` commit without everything behind it; when the bundle therefore fails `base-missing`, the target replies `need-objects` once more with no `have`.
  - The target stages the uploaded bundle in a private `0600` file under `<userDataRoot>/workspaces/staging/` claimed by a sibling `.lck` lock (reusing §12.4's crash-safe stage-claim sweeper so killed processes never leak staging files), verifies SHA-256 and the compressed byte ceiling, unpacks into a temporary quarantined object directory with read-only `GIT_ALTERNATE_OBJECT_DIRECTORIES` pointing at the offer repository and `transfer.fsckObjects=true` / `index-pack --strict` (hooks, fsmonitor, filters, drivers, and helpers disabled), enforces the decompressed byte ceiling there, rejects any bundle missing `commit` or advertising unexpected refs (`invalid-bundle`), and inspects `commit`'s tree inside quarantine for `.lando/plugins` (`app-plugins`) BEFORE touching the offer repository or admitting the request.
  - Only after quarantine verification passes does `create` enter §9.3 step 3 `Admit` (rechecking offer, permissions, name, quota, budget, and effective headroom atomically). Inside step 4 `Work`, the target creates the workspace repository from the offer repository and the quarantined objects together. A received commit is never added to the offer repository, whose objects, refs, and `HEAD` a `create` MUST NOT change. Submodules and LFS credentials are never transferred.
- **Workspace repository.** A workspace is a complete, ordinary Git repository in its own folder, `<name>-<id8>` in `<project root>.workspaces/`. It MUST NOT be a linked worktree (§24.8) and MUST NOT share, borrow, or hard-link objects, refs, or configuration with the project. Lando mounts a linked worktree's common Git directory into its containers, so a workspace built that way could change the project's branches, or plant a hook or setting that runs on the host the next time the person uses Git in the project. Moving or deleting the project MUST NOT break a workspace. This isolates the project's repository only: a workspace's own Git configuration is writable by its containers, so host Git in a workspace folder is as trustworthy as the code that ran there.
  - **History.** Git writes one pack with the history of `commit`, of each remote's default branch (its recorded `HEAD`, or `main` or `master` when the project recorded none), and, when the project's current branch is at `commit` and can exist beside the workspace's own, of that branch and its upstream. Tags on `commit`'s history come along. No other branch, stash, reflog entry, or unreachable object enters the workspace. A shallow project, and a partial one that lacks part of this history, is refused with the command that completes it. A project whose object store reads from another repository, through a link or an alternate, is refused with the command that ends that: a container could have added it, and copying history would hand over the other repository.
  - **Configuration** is generated from known values, never copied by section: remote names, fetch and push addresses, and the default push remote, all without credentials, the effective author and committer name and email, line-ending, symbolic-link, and long-path settings, the object format, and the upstream of a branch that came along. The project's `info/exclude` and `info/attributes` are copied as data. Hooks, filters, drivers, helpers, and includes MUST NOT be.
  - **One step.** The repository is built in a hidden sibling folder and appears at its path by one rename, complete or not at all. The repository carries the `workspaceId` as its creation token, which the §9.3 step 3 `Admit` checkpoint already holds. After a crash, a folder with that token means complete, no folder at the path means not applied, and any other folder is foreign: it is refused `name-in-use`, never adopted, changed, or removed. A resume first deletes the hidden folder the token names. A file whose committed line endings do not match its attributes shows as changed, as in any fresh clone, and is not an error. A disk that does not give back the files Git wrote, such as one that cannot tell apart names that differ only in case, fails the create and names them.
- **Create.** The target creates the workspace repository from the pinned `commit` on a new branch `<name>` with an **inert checkout** (Git hooks, fsmonitor, filters, drivers, and helpers disabled, matching §12.8.1), then sets up the isolated app as §24.8 does for a worktree. When `commit`'s tree contains `.lando.ts` (or unapproved host code), it writes only the isolated app name in `.lando.local.yml` without evaluating `.lando.ts`, deferring `.lando.ts`-dependent route/port reconciliation until `start` after `app:trust`. The name must be a single valid slug, never a path or ref. An existing app of that name is refused `name-in-use`, never adopted. It passes no seeding, checkpoint, or local-override copy and never edits authored service resource limits in `.lando.yml` or `.lando.local.yml`.
- **Git pin.** Create records the identity of the workspace's folder and Git directory. Identity is the physical path plus the directory's inode and, where the disk records one, creation time; a device number is not part of it, because some hosts renumber devices at boot. Every later inspection passes that pin and first verifies it. The Git owner verifies each populated submodule's worktree and metadata against its parent before descending. A redirected `.git` entry or configuration at any level fails `git-redirected`.
- **Not startable.** A created workspace that needs approval, or whose start failed with the app observed stopped, is retained `stopped` with a `reason` and no claim.
- **Fetch (`apps:workspace:fetch`).** Under the shared workspace operation lock (works on a `running` or `stopped` workspace; fails `WorkspaceRequestError` `invalid-state` on `partial`), the handler verifies the Git pin and snapshots `headCommit` once. If stopped, it also inspects `dirty` and `omitted` (exempting the unchanged managed `.lando.local.yml` override).
  - The receiving repository is the caller's own project, or the offer repository on a host-native fetch outside the original client. The commits land in its `refs/lando/workspaces/<name>-<id8>`, and nothing else in it changes: not `HEAD`, a branch, or a file. `git switch -c <branch> <ref>` continues the work there, and the human result prints that command.
  - The receiver offers up to 64 local `have` commit OIDs (including `baseCommit` and the ref's current commit when present). If `headCommit` is already reachable from any of them (covering 0-commit workspaces, repeated idempotent fetches, and ancestor resets behind `baseCommit`), no bundle is sent (`bytes` and `sha256` omitted), even from a shallow repository; otherwise the workspace's side builds a Git bundle for `headCommit` excluding them with hooks/fsmonitor/filters/drivers disabled and re-verifies the Git pin (`git-redirected` / `unstable` on change). Over SSH it streams exact bytes + SHA-256 within `--max-size` (default `32MiB`, max `256MiB`; `too-large` otherwise) closed by `end { ok: true, bytes, sha256 }` or `end { ok: false, error }`. A local fetch uses the same bundle and checks without that limit.
  - The receiver stages the bundle under `<userDataRoot>/workspaces/staging/` (claim-locked), verifies SHA-256 and byte limits, runs `transfer.fsckObjects=true` / `index-pack --strict` (hooks/filters disabled), verifies its sole advertised commit equals `headCommit` (`invalid-bundle` otherwise), and fails `base-missing` if prerequisite objects are absent locally. A shallow or partial receiver can lack objects behind a `have` it offered, so after `base-missing`, or after a zero-byte answer for a `headCommit` it does not hold with all its files, it asks once more with no `have` before failing. Then it updates the ref atomically. The ref follows a rewritten or reset workspace and keeps a reflog, so commits an earlier fetch brought in stay recoverable for as long as Git keeps reflog entries (30 days by default).
  - The client records `lastFetchedCommit: headCommit` and updates `headCommit` on the workspace entry.
- **Export (`apps:workspace:export`).** Under the exclusive workspace lock the handler observes the app stopped and file sync drained (`not-stopped` otherwise), then relays the Git owner's patch from `baseCommit` through committed and pending tracked changes. Lossless means that applying the patch to `baseCommit` yields exactly the tree Git would record for the tracked files on disk under Git's own line-ending and encoding rules; external filters never run. A changed file that a configured external filter controls (edited Git LFS content, git-crypt) is not representable, because only that program knows what Git would record and the raw bytes can be a decrypted secret. An LFS file whose size and SHA-256 match its stored pointer is unchanged. Both hold on a host without Git LFS too, where Git itself would record the content in place of the pointer. A changed submodule pointer is representable. If the owner cannot prove a lossless patch, including when a submodule contains edits or extra files, a filtered file changed, the index has conflicts, or a staged version differs from both `HEAD` and the file on disk, fail `unrepresentable` and name the paths. Only untracked and ignored paths in the parent worktree go in `omitted`, a whole directory as one entry, the `.git` of a repository inside a folder with tracked files as untracked, and the unchanged managed override not at all; `complete` means the list is empty.
- **Export delivery.** Post-stream inspection differences close the stream with `end { ok: false, error }` (`unstable`). The client creates `--output` exclusively and owner-only, refuses an existing path, a symlinked final component, and a destination inside a project worktree that Git does not ignore, and never writes the payload to stdout or a result. Past `--max-size` it fails `too-large`. A failure leaves no file.

### 8.1 Handing work to an agent or harness

Workspaces is harness-neutral and defines no prompt format, queue, or agent protocol:

1. **Ordinary repos (Day 1, no `agent:` block needed):** Run commands directly inside any workspace container via `lando workspace:exec spike -- <cmd...>` (or point an external host harness at the local `directory` or an opt-in `--allow host-session` machine).
2. **Isolated §24.3 sandboxes:** Submit typed work as a container tooling task declared for the sandbox service (§8.5.1):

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

Both `workspace:run` and `workspace:exec` return the process exit code and bounded redacted output when it exits, never prompt, and run only in a running workspace with valid §7.9 approval (direct or inherited). An orchestrator retrieves commits with `workspace:fetch` (or uncommitted tracked changes with `workspace:export` after `workspace:stop`).

## 9. Admission and lifecycle

### 9.1 Budget, claims, enforcement, headroom, and quota

- **Budget.** `workspace:budget` sets or shows it. Unset, it is half the detected logical CPUs (at least one) and half the detected physical memory; undetectable, admission is refused `budget-unknown`. A budget set below current claims only blocks new admissions.
- **Claim.** CLI and MCP parsing, frozen intent, its digest, and peer frames preserve omission of each resource independently. At quote and first admission the target defaults absent CPU to `min(2, CPU budget)` and absent memory to `min(4GiB, memory budget)`, never to remaining capacity. Explicit values are never reduced. First admission fixes the claim (recording `enforcement: "pending"` while `creating`/`starting` until live provider capability inspection settles); later starts reuse it.
- **Per-container enforcement (`deploy.resources`).** Inside exact-root activation, AFTER `ensureReady` launches any idle runtime so live cgroup placement is observed (§5.4, §5.8.1), Workspaces inspects the selected `RuntimeProvider`'s live capabilities:
  - When the provider declares `deploy.resources`, Workspaces passes the admitted claim as a workspace-scoped per-container ceiling into exact-root planning/apply without editing `.lando.yml` or `.lando.local.yml` and without writing those workspace-capped plans into the ordinary `app-plan` cache (§12.1). For each started service container (including generated companions and prepare jobs), `limits.cpus = min(positive(authored), claim.cpus)` and `limits.memory = min(positive(authored), claim.memory)` (treating authored `0` as uncapped so the claim applies), and any `reservations.memory` above the effective `limits.memory` is clamped to the effective `limits.memory`. The workspace records `claim.enforcement = "per-container"`. Per-container ceilings prevent any single container from exceeding the workspace claim; they are not a shared aggregate cgroup across multiple containers (which remains governed by the accounting budget and live host headroom).
  - When the provider withholds `deploy.resources` (such as undelegated rootless Podman or macOS/Windows managed Podman prior to cgroup verification), Workspaces injects no container ceiling (authored app limits still fail §5.4 planning as usual) and records `claim.enforcement = "advisory"` with `enforcementReason = "provider-unsupported"`.
- **Live host headroom.** Alongside the accounting budget (`claimed + requested <= budget`), the target samples live host headroom (`availableMemoryBytes`, `detectedMemoryBytes`, `detectedCpus`, `loadAverage1m`) through an injectable OS headroom service (Linux `/proc/meminfo` `MemAvailable`, macOS available/reclaimable memory, Windows `GlobalMemoryStatusEx`). To prevent concurrent admissions from double-spending free RAM before new containers allocate memory, define `effectiveAvailableMemoryBytes = max(0, availableMemoryBytes - pendingStartingMemoryBytes)`, where `pendingStartingMemoryBytes` sums the memory claims of other workspaces currently in `creating`, `starting`, or `partial` with a held claim. When `availableMemoryBytes` is observable:
  - In `quote`, let `reclaimableRunningMemoryBytes` sum the memory claims ONLY of **running** expired workspaces (never already-stopped workspaces whose RAM is already counted in OS `availableMemoryBytes`). If `effectiveAvailableMemoryBytes + reclaimableRunningMemoryBytes < requested.memory`, the candidate is `refused` with reason `host-pressure`; if `effectiveAvailableMemoryBytes < requested.memory` and `effectiveAvailableMemoryBytes + reclaimableRunningMemoryBytes >= requested.memory` (and the accounting budget fits after reconcile), the verdict is `fits-after-reconcile`.
  - In `create` and `start`, step 1 reconciles expired and stopped workspaces first, then re-samples `availableMemoryBytes` and recomputes `effectiveAvailableMemoryBytes` under the target transition; if `effectiveAvailableMemoryBytes < requested.memory`, admission refuses `host-pressure`.
  - If a host cannot report `availableMemoryBytes`, omit it rather than falsely refusing admission.
- **Cost.** A workspace holds its claim from admission until proven stopped, and one unit of its offer's quota while it exists. A workspace observed running without a claim is given one; the installation reports `overcommitted` until it fits.

### 9.2 Placement

- Default `local`. A named alias means that machine or a refusal. `auto` is opt-in: `local`, then bound aliases in ascending order, first machine that satisfies both accounting budget and effective live memory headroom. Nothing moves a workspace.
- `quote` and `--dry-run` change nothing. A quote counts claims that reconciliation would release as `reclaimable` (budget) and running expired workspaces separately for headroom; claims held by an operation or use in progress are not reclaimable.
- The client may try another machine only after `undelivered`, a refused quote, or a `create` denied or refused in admission (including `over-budget`, `host-pressure`, `quota`). Reconcile failures on other workspaces are receipt `warnings` only.
- `--wait` retries capacity and headroom checks in the foreground, holding no lock between attempts and promising no order. Each attempt is a new request; an unanswered mutation is never retried.

### 9.3 Ordering and locks on the target

Two kernel locks in `<userDataRoot>/operation-locks/` (§12.7), acquired in strict total order (`workspaceId` lock → `repo` lock → `target.json` bucket lock → §6.15 app root mutation lock); nobody holds two workspace locks or two repo locks:

- **Workspace operation lock** (per `workspaceId`): lifecycle requests (`create`, `start`, `stop`, `remove`) and `export` take it exclusively; uses (`run`, `exec`, `attach`, `fetch`, `preview`) take it shared so concurrent uses coexist while blocking exclusive lifecycle mutations. Nobody waits for it. Because §12.7.1 shared kernel locks write no diagnostic record, each active use additionally creates one claim-locked marker file `<userDataRoot>/workspaces/uses/<workspaceId>/<kind>-<useId>` guarded by a sibling `.lck` exclusive advisory lock (same §12.4 stage-claim pattern): read-only `status`/`list` and step 2 `busy` observe live use counts and kinds by non-blocking lock probe without writing or trusting stale files, and step 1 `Reconcile` sweeps stale use files whose `.lck` is free.
- **Repository lock** (per canonical common Git directory digest of the receiving project or offer repository): `fetch` takes it exclusively while it adds objects and updates a ref there; `create` takes it shared while it reads history, so creates run side by side. A workspace's own repository needs no lock beyond the workspace lock.

Execution sequence for mutating requests:

1. **Reconcile.** Before a mutation, visit workspaces whose `workspaceId` lock can be taken exclusively (skipping held ones) and sweep stale unlocked use markers:
   - A `creating`, `starting`, `stopping`, or `removing` workspace whose lock is free with an in-flight marker had a crashed owner: convert it to `partial`, and if the app is observed stopped (or never created), release its claim (also freeing it from `pendingStartingMemoryBytes`).
   - A `partial` workspace holding a claim whose app is observed stopped releases its claim (settling `partial` with `claim: none`).
   - A `running` workspace whose app is observed stopped (power loss, `lando stop`, `apps:poweroff`) transitions `running -> stopped` and releases its claim.
   - A `running` workspace past `expiresAt` is stopped and released once observed stopped.
   - A `stopped` workspace whose app is observed running out of band (for example, started directly via `lando start` in its folder) adopts its stored claim and transitions `stopped -> running` (likewise, a `partial` workspace with `claim: none` observed running out of band adopts its stored claim while staying `partial`), reporting `overcommitted` if total claims now exceed the budget.
2. **Own lock.** Held exclusively: `in-progress` when `target.json` holds an in-flight marker for the same `requestId`, else `busy` (including during pre-`Admit` upload or `export`). For exclusive requests, held by uses: `busy`, naming active use kinds observed via live use-marker lock probes (shared uses coexist). Free with an in-flight marker: the owner crashed; its request becomes a checkpoint and the workspace `partial`.
3. **Admit.** (For `create` needing objects, quarantine verification runs before this step per Workspaces §8; for `remove`, step 1 `Quiesced` through step 4 `Guards` run under the exclusive `workspaceId` lock before transitioning to `removing` so pre-deletion refusals leave `stopped`/`partial` untouched.) In one `target.json` transition, replay a matching terminal outcome or check scope, offer, permissions, state eligibility, and the fence (Workspaces §5). Check name and quota only for a new workspace, budget and effective headroom only for a new claim. A current checkpoint continues with its existing generation, resources, and completed steps; refusal to resume preserves it. `start` on an already-`running` workspace is idempotent (refreshing `--ttl` if given, advancing `generation`, and settling without restarting containers); a fresh `start` on `partial` fails `WorkspaceRequestError` (`invalid-state`). A stop or remove never needs capacity, and `remove` from `partial` requires `claim: none` (a running `partial` workspace must be stopped first). Record a new request's refusal or its digest, state, claim, generation, and in-flight marker before replying or acting.
4. **Work,** recording each completed step, then **settle** from observed state in one transition and clear the marker.

Declared `target.json` workspace state transitions (`defineTransitions`):

| State | Claim | Leaves by |
|---|---|---|
| `creating`, `starting` | held | `running`; `stopped` with reason; `partial` |
| `running` | held | `running` (idempotent start refreshing TTL and generation); `stopping`; `stopped` (reconcile observed out-of-band stop) |
| `stopping` | held until proven stopped | `stopped`; `partial` |
| `stopped` | none | `starting`; `stopping` (idempotent stop advancing generation); `running` (out-of-band running claim adoption); `removing` |
| `removing` | none | `stopped` (aborted `changed` before any deletion); removed (tombstone written); `partial` (mid-deletion failure) |
| `partial` | held unless the app is proven stopped | `partial` (reconcile releases held claim once app observed stopped, or adopts stored claim if observed running out of band); resume of the newest request (`creating` / `starting` / `stopping` / `removing`); `stopping`; `removing` (only when `claim` is `none`) |

- **Failure.** A failed or cancelled create or start settles `stopped` and releases its claim only when the app is observed stopped; otherwise it leaves a checkpoint, `partial`, and the claim, with `workspace:stop` next.
- **Uses.** `run`, `exec`, `attach`, and `preview` start only on a `running` workspace; `fetch` starts on a `running` or `stopped` workspace. Every use holds the shared workspace lock, so reconcile skips the workspace and exclusive `stop` / `remove` return `busy` while concurrent uses coexist. At least every 5 seconds an active `run`, `exec`, `attach`, or `preview` checks, and ends itself with `WorkspaceUseEndedError` when its offer is revoked (`revoked`), its §7.9 approval (direct or inherited) was revoked (`approval-revoked`), the app is observed not running (`app-stopped`), or, for a preview, `expiresAt` has passed (`expired`). A dropped connection or interrupt ends it at once. Ending reaps its task, exec process, session (and process group), or tunnel. `offer:revoke --drain` waits up to 10 seconds for uses.
- **TTL.** `expiresAt` is set at each successful start from the stored or given `--ttl` and cleared at stop. It acts only in step 1 of a later mutating request; `status` only reports `expired`.
- Elapsed time, an unreachable machine, or a missing client frees, stops, and deletes nothing.
- **Stop** stops the whole app, drains file sync, and deletes nothing.

### 9.4 Remove

`apps:workspace:remove` runs natively on the hosting machine **or** over `ssh` for clean, preserved workspaces within the caller's scope (including under a revoked offer so clients can retire finished workspaces).

- **Client pre-checks and confirmation.**
  - `--include-ignored` is strictly host-only: if passed for a remote workspace, fail `not-host` before opening SSH. The `remove` peer method has no `includeIgnored` field.
  - For a remote workspace, the client resolves candidate `preservedCommit = headCommit ?? lastFetchedCommit ?? commit` from its workspace record and verifies locally in the client repository (using inert `@lando/git`) that `preservedCommit`'s commit and tree objects are actually present AND reachable from a non-ephemeral local ref (`refs/heads/*`, `refs/remotes/*`, `refs/tags/*`, or `refs/lando/workspaces/*`). Only when verified does the client include `preservedCommit` in the frozen request.
  - Before executing (locally after guards, or remotely before sending `remove`), `CommandConfirmation.require` runs locally: locally it names the checkout directory, volumes, and (with `--include-ignored`) ignored files by count and first entries; remotely it names the machine alias, workspace name/id, and that its remote checkout and app volumes will be deleted (never expecting host paths or volume lists over SSH).
- **Target execution.** Every run, a repeat after `partial` included, executes under the exclusive workspace lock for whatever remains. Steps 1–4 run BEFORE committing `removing` in `target.json`, so any pre-deletion refusal settles without moving the workspace to `partial` or dropping a held claim:
  1. **Quiesced.** Observe the app stopped and file sync drained, else `not-stopped` (keeping the workspace's existing state and claim; a running `partial` workspace must be stopped via `workspace:stop` first).
  2. **No folder.** If a `partial` `create` checkpoint proves the workspace folder never appeared (cleaning only the hidden folder its token names), or on host-native removal when the recorded folder is already absent on disk and provider resources are proven absent, skip steps 3 and 4, commit `removing`, and retire the record directly.
  3. **Bring commits home.** On the machine that holds the receiving repository, fetch `headCommit` as `workspace:fetch` does, so committed work alone never blocks a removal. The guards below still decide.
  4. **Guards.** Verify the Git pin and inspect. No flag overrides these refusals:
     - `main-checkout`, `dirty` (tracked changes or an unfinished merge, rebase, cherry-pick, revert, or bisect), `untracked` (non-ignored untracked files, files inside an uninitialized submodule's folder, a Git repository inside a folder with tracked files, which Git's own status does not show, or a changed managed `.lando.local.yml` override). Inspection compares content itself: index flags (`assume-unchanged`, `skip-worktree` on a file that exists), cached index state, and `ignore` settings MUST NOT hide a change. What counts as a change is what Git would record here, so `core.fileMode`, `core.symlinks`, and line-ending settings apply as they do for the person's own Git, and a downloaded, unedited Git LFS file is clean. The pointer proves an LFS file even when this host has no Git LFS. A file another external filter controls counts as changed when it differs from what is stored after Git's own conversions, because the filter never runs.
     - `unmerged`: refuse unless every commit that `HEAD`, a branch, a tag, or a stash (older ones included) of the workspace names is contained in a local branch, remote-tracking ref, tag, or `refs/lando/workspaces/*` ref of the receiving repository, **or** (for `ssh` origin) in the `preservedCommit` the request carries. Name each ref that is not. What the workspace's own repository says about its remotes proves nothing, because its containers can write it.
     - `submodule`: refuse if any submodule at any depth is populated, its state cannot be verified, or submodule metadata remains. Even a clean checkout can have local commits in that metadata. Name the affected paths so the person can preserve the work. Never deinitialize or force removal. An uninitialized gitlink alone does not block removal.
     - `ignored`: refuse for any ignored files in the workspace **other than the unchanged managed `.lando.local.yml` override** over SSH (directing the caller to remove on the host), and locally unless `--include-ignored` is set. `--include-ignored` never authorizes deleting submodule contents or metadata. The refusal, and the confirmation when the flag is set, name every ignored folder that is a Git repository of its own, bare ones included (a dependency cloned from source, a module under development), because its commits can exist nowhere else.
  5. **Delete.** Commit `removing` in `target.json` (only after step 1 confirmed `claim: none` and step 4 passed). Guarded destroy with the inspection identity from step 4 repeats steps 1 and 4 under the root mutation lock (§6.15) immediately before deleting volumes and again before deleting the folder. Any difference fails `changed` and deletes nothing further (settling back to `stopped` if zero deletion steps completed, or `partial` if deletion already started).
  6. **Settle.** Record each finished step; a mid-deletion failure leaves `partial`. The result names the ref that holds the workspace's commits.

The target then keeps, for the life of the installation, a tombstone: scope, `workspaceId`, and its request digests and outcomes. A resumed request whose `(requestId, digest)` matches a recorded tombstone entry replays that terminal outcome (returning success for the completing `remove`); a matching `requestId` with a different digest fails `intent-changed`; any other request for that `workspaceId` answers `WorkspaceRequestError` (`removed`) and never recreates. The client drops its record on learning it.

## 10. State

Two core `StateStore` buckets under `<userDataRoot>/workspaces/` (§12.4, §12.7.2), each one owner-only (`0600`) JSON file, advisory-locked, version 1, with declared transitions (`defineTransitions`), fail-closed on corruption and on a newer version, and registered in the persisted-store inventory:

| Bucket | Path | Holds |
|---|---|---|
| `client` | `<userDataRoot>/workspaces/client.json` | Projects (`projectId` by canonical repository root); bindings by project and alias; workspaces (enforcing project-wide active name uniqueness across `local` and bound machines, storing per-workspace `(label, offerGeneration)`, last observed info, `headCommit`, and `lastFetchedCommit`); stored requests (frozen intent, digest, delivery). |
| `target` | `<userDataRoot>/workspaces/target.json` | `installationId`; budget; offers; hosted workspaces (scope, name, root, base checkout root and native directory identity, Git pin, commit, branch, state, reason, generation, claim, sandbox, services, TTL, `expiresAt`, in-flight marker); request records (scope, `workspaceId`, `requestId`, digest, outcome or checkpoint); tombstones. |

Both roles use the one `installationId` in `target`. Transient bundle staging (`<userDataRoot>/workspaces/staging/`) and active-use markers (`<userDataRoot>/workspaces/uses/<workspaceId>/`) use owner-only `0600` files (and, for the Git owner's private views and quarantined objects, `0700` directories) in `0700` directories claimed by sibling `.lck` exclusive advisory locks and swept using the §12.4 `transfer-staging` rule so killed processes never leak files or stale use counts. Worktree commands and checkpoint Git metadata reads also use `workspaces/staging/` for their private Git views and staged worktree operations. Records hold identifiers, digests, paths, and figures only: no secret, link, patch, bundle, task input, or command output.

## 11. Errors

Tagged errors in `@lando/sdk/errors` with `message`, `remediation`, and a closed `reason`; the receipt, when one exists, is `context.receipt`.

| Tag | Reasons |
|---|---|
| `WorkspaceUnavailableError` | `prerequisite-missing` |
| `WorkspaceMachineError` | `unknown-alias`, `not-bound`, `unreachable`, `host-unverified`, `host-key-changed`, `account-mismatch`, `installation-mismatch`, `command-missing`, `not-lando-v4`, `in-use`, `unknown-offer`, `offer-exists`, `protocol`, `denied` (with the Workspaces §7.2 reason) |
| `WorkspaceAdmissionError` | `over-budget`, `host-pressure`, `budget-unknown`, `quota`, `no-candidate`, `wait-expired`, `busy`, `in-progress` |
| `WorkspaceSourceError` | `not-a-repository`, `not-main-worktree`, `not-an-app`, `commit-missing`, `base-missing`, `source-dirty`, `app-plugins`, `git-redirected`, `too-large`, `invalid-bundle`, `unstable` |
| `WorkspaceRequestError` | `unknown-request`, `intent-changed`, `name-in-use`, `stale`, `invalid-state`, `removed` |
| `WorkspaceUncertainError` | `response-lost`, `timeout`, `outcome-unknown` |
| `WorkspaceNotStartedError` | `approval-required`, `start-failed`, `agent-not-permitted` |
| `WorkspaceNotFoundError` | `unknown` |
| `WorkspaceRunError` | `approval-required`, `unknown-task`, `invalid-input`, `sensitive-input`, `host-task`, `destructive-task`, `unresolved-task`, `agent-not-permitted`, `not-running` |
| `WorkspaceExecError` | `approval-required`, `host-exec-forbidden`, `no-primary-service`, `unknown-service`, `agent-not-permitted`, `not-running`, `no-sandbox`, `non-interactive` |
| `WorkspacePreviewError` | `approval-required`, `not-running`, `preview-unavailable`, `non-interactive` |
| `WorkspaceUseEndedError` | `revoked`, `approval-revoked`, `app-stopped`, `expired` |
| `WorkspaceExportError` | `not-stopped`, `too-large`, `unstable`, `unrepresentable`, `output-exists`, `output-unsafe`, `output-in-source`, `base-missing` |
| `WorkspaceRemoveRefusedError` | `not-host`, `not-stopped`, `dirty`, `untracked`, `ignored`, `unmerged`, `main-checkout`, `submodule`, `changed` |

Owner errors pass through unchanged, including `CommandConfirmationError`, `AppWorktreeError`, provider and readiness failures, `AgentProviderUnavailableError`, `TunnelVisibilityError`, `CommandStdioError`, and `StateStoreError`.

## 12. Conformance

Tests use doubles for SSH, host headroom, and the Workspaces §3.1 capabilities and MUST prove each row.

| Behavior | Scenario | Evidence |
|---|---|---|
| Cold path | Workspaces unused | Zero handler module import, state read, or process spawn |
| Bootstrap & routing | Client command; `apps:workspace:peer` `hello` from home directory; `workspace:*` with app `commandAliases.enabled: false` or shadowing task/plugin; `lando help workspace` | No provider on client; no cwd app required or evaluated; `workspace:*` routes to core built-ins before app discovery; `help workspace` renders topic |
| Origin | SSH request claims `native` | Always `ssh`; no self-invocation used locally |
| Local | First create; first `--dry-run` | No offer or binding needed; dry run writes nothing and reads no project configuration |
| App plugins | `.lando/plugins` in offered checkout, pinned commit (including quarantined bundle), workspace root, or host MCP directory | `app-plugins` before workspace creation, activation, or MCP plugin generation lease; never loaded; `stop`, `fetch`, and `remove` work |
| Enrollment & re-bind | `machine:add`; target reinstalled; offer recreated while workspaces drain | Label sent only after v4 `hello`; `installation-mismatch` / `in-use`; per-workspace `(label, offerGeneration)` preserved |
| Verification | Unknown host; changed key or account; no `lando`; non-v4 `lando` | Matching reason before any project fact; fixed SSH command uses `apps:workspace:peer` |
| Protocol | Bad frame, oversized frame, missing `end`, `end { ok: false, error }`, digest mismatch | Abort or exact late tagged error; work reaped; staged bundle and output files deleted; only frames on stdout |
| Scope & uniqueness | Two clones on one offer; duplicate workspace name across `local` and `builder`; binding re-added; offer re-created | Mutually invisible on CLI and MCP; cross-machine duplicate refused `name-in-use`; own workspaces relisted; `stale-offer` |
| Outbound transfer & inert checkout | Target lacks `--ref`; `--no-transfer`; bundle exceeds `--max-transfer`; extra ref or corrupt object (`fsck`); commit has relative `core.hooksPath`/filter or `.lando.ts`; drop mid-bundle then resume; killed staging cleanup | Pre-admit `need-objects` and quarantined `fsck` + `.lando/plugins` check; hooks/filters never run on checkout; `.lando.ts` not evaluated on create; offer repository unchanged; claim-locked staging swept; resume completes with one workspace |
| Workspace repository | Project with hooks, filters, and credentials in its Git config, deleted commits, and unrelated branches; container writes the workspace's Git config, then host Git runs in the project; project moved or deleted; crash before and after the rename; foreign folder at the path; shallow or partial project; disk that ignores case | Nothing from the project's config runs; no credential or unrelated commit in the workspace; nothing the container planted runs in the project; workspace still works; token decides `not applied` / complete / foreign; refusal names the completing command or the files |
| Trust inheritance | Base approved for §7.9 exposures (`agent.sandboxes.*` with web route, `egress.credentials`, external bind); matching branch vs changed egress vs historical removed digest vs incomplete inventory vs `:host` event vs `.lando.ts` vs Git-include credentials vs `app:trust --revoke` (including during active `attach`/`run`/`exec`) vs `--require-workspace-trust` | Matching exposures start immediately (`trust: "inherited"`, route suffix normalized); historical digest, incomplete inventory, host code, `.lando.ts`, Git-include creds, revocation, or `--require-workspace-trust` fail `approval-required` and end active uses (`approval-revoked`); no workspace-root record written |
| Capacity & enforcement | Race for last CPUs/quota/name; concurrent creates from one offer repo; provider with `deploy.resources` (post-`ensureReady`) vs without; authored limit tighter vs looser than claim; `reservations.memory` above claim; `app-plan` cache isolation | One winner; creates read the repo side by side; per-container limits capped at `min(authored, claim)` with `reservations.memory` clamped (`enforcement: "per-container"`); ordinary `app-plan` cache unchanged; provider without knob runs uncapped (`enforcement: "advisory"`, `provider-unsupported`); host-proxy suppressed |
| Headroom | Accounting budget fits but `availableMemoryBytes < requested`; two concurrent creates racing for remaining RAM; crashed `creating`/`starting` (`partial` with held claim) reconciled on next mutation; out-of-band `lando start` on a `stopped` or `partial` (`claim: none`) workspace reconciled on next mutation; already-stopped expired workspace vs running expired workspace in `quote`; `--machine auto` with strained local and healthy builder | `host-pressure`; second concurrent create sees `effectiveAvailableMemoryBytes` reduced by first `creating`/`partial` claim; crashed owner reconciled to `partial` and freed once observed stopped; out-of-band running workspace adopts stored claim (`stopped -> running` or `partial` with held claim) and reports `overcommitted` when over budget; `quote` counts only running expired workspaces for headroom; `auto` selects `builder` |
| Claim defaults | Empty host budgeted at 1 CPU and 2 GiB; omitted flags vs explicit `--cpus 2` or `--memory 4GiB`; budget changed; memory undetectable | Omitted fits at 1 CPU and 2 GiB; explicit refused unshrunk; admitted claim unchanged; `budget-unknown` |
| Delivery & resume | Failure before method frame; dropped `create`/`remove`; HEAD moved; conflicting flag; settled; crashed `create` checkpoint before vs after the workspace folder appears (same workspace vs foreign collision); tombstone replay after revoked offer deletion | `undelivered`; `response-lost`, machine fixed, `pending` row; frozen intent; `intent-changed`; replay; an earlier `create` resume re-requests objects without colliding on own name/quota; crashed `create` finishes own verified workspace without adopting a foreign folder; tombstone replays completing `remove` and answers `removed` to other requests |
| Fence & state | Late original after resume; late start after stop; late stop after start; superseded checkpoint; idempotent `start` on `running`; fresh `start`/`fetch` on `partial` | One outcome; `stale` for each late request; idempotent `start` advances generation and refreshes TTL; `invalid-state` on `partial` |
| Exec & attach | `workspace:exec spike -s web --format json -- bun test`; no primary service; `--service :host`; unselected sandbox; `attach` without sandbox; `attach --host` with and without `--allow host-session`; non-interactive `attach`/`preview` | Leading `<ws>` + flags parse before `--`; `no-primary-service`; `host-exec-forbidden`; `agent-not-permitted`; `no-sandbox`; `--host` gated by `host-session` (`denied: not-permitted`) and running state, reaped on revoke/approval-revoke/stop/drop; `WorkspaceExecError`/`WorkspacePreviewError` `non-interactive` |
| Run policy | Host site, `lando:` step, destructive, unresolvable, sensitive input, undeclared, unselected sandbox, stopped target, revoked approval, interrupted run | Refused before execution; nothing started; no host-proxy; interrupted run ends `outcome-unknown` and is not rerun |
| Uses | Concurrent uses (`fetch` + `exec`); crashed use marker; TTL or `stop` during a use; revoke, approval-revoke, outside stop, preview expiry, drop, interrupt | Concurrent uses coexist and report accurate live counts via claim-locked use markers; crashed marker ignored on probe and swept on reconcile; exclusive `stop`/reconcile sees `busy` with live kinds; use ends and reaps cleanly, no preview state |
| Fetch | Local/native client fetch vs host-native fetch across scopes; SSH 0-commit and repeated idempotent fetch; forward/rebased/ancestor-reset fetch; corrupt bundle (`fsck`); missing base; shallow or partial receiver | Lossless commits in `refs/lando/workspaces/<name>-<id8>`; reachable `headCommit` transfers zero bytes (`bytes`/`sha256` omitted); ancestor/rebased handled via `have`, with the replaced commits in the ref's reflog; `invalid-bundle`; `base-missing`; unchanged `.lando.local.yml` omitted from `omitted` |
| Export | Over 512 KiB; over `--max-size`; not quiesced; bad destination; untracked/ignored files; binary/mode/gitlink; dirty nested submodule hidden by `ignore=all`; change mid-stream | Byte-exact; `too-large`; `not-stopped`; refused; `omitted`; lossless patch; `unrepresentable`; `end { ok: false }` -> `unstable`; no file on failure |
| Removal | Clean fetched remote remove (including with unchanged `.lando.local.yml` and under revoked offer); 0-commit transferred remote remove; commit reachable only from another branch, a tag, or a stash; unfinished rebase; pre-deletion guard refusal (`unmerged`/`dirty`) followed by `fetch`/`start`; running `partial` remove refused without dropping claim; remote `--include-ignored`; local remove after `fetch` (`refs/lando/workspaces/*`); `partial` with no folder and missing-root host cleanup; each guard (`dirty`, `untracked`, `unmerged`, `main-checkout`, `submodule`, `changed`); rerun after `partial` | Clean fetched and 0-commit remote removes succeed; local committed work comes home first; a commit only another ref names fails `unmerged` and names it; pre-deletion refusals keep `stopped` (leaving `fetch`/`start` usable) and keep any `partial` claim; remote `--include-ignored` fails `not-host`; unchanged `.lando.local.yml` exempted from `ignored`; submodule fails even locally with `--yes --include-ignored`; no-folder/missing-root retires cleanly; rechecked under root mutation lock before volumes and before folder |
| Unbinding | Records exist; `--yes` alone; `--forget-workspaces`; lost client | `in-use`; nothing forgotten; listed and dropped; host removes natively |
| MCP | Defaults; allowed `create`/`exec`/`fetch`; `list` flags; `never` ids (`remove`, `attach`, `export`, `preview`, `offer`, `machine:*`, `budget`); no `appPath`; sandbox bridge; `lando:` step | None default-allowed; `auto` and non-interactive `exec` accepted; forbidden flags/ids rejected; minimal-tier dispatch with no app-local plugin generation; absent from sandbox bridge; refused in `lando:` steps |
| State | Corrupt `target` bucket | Fails closed; nothing freed |

## 13. Non-goals

- Multi-user hosting, hostile-code isolation, or workspace-wide aggregate cgroups across multiple containers beyond per-container `deploy.resources` limits.
- Moving a workspace between machines, automatic spill, fair queues, background expiry, or a persistent fleet daemon/scheduler.
- Continuous bidirectional filesystem sync, automatic push/merge to remotes, or secret synchronization across machines.
- Unconsented host-code or Git-include credential inheritance by workspaces, remote deletion of ignored files, port forwarding, or public/detached previews.
- An agent prompt format, job queue, or agent harness protocol.
- Projects with app-local plugins.
- A Landofile key, global-config key, or lifecycle event family.
