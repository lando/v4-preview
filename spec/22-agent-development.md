# Lando v4: Agent-Based Development

> **Part 22 of 22** · [Index](./README.md)
> **Read next:** *(end of spec)*

**Agent-based development** makes AI coding agents first-class operators inside and alongside Lando environments without coupling core to any specific coding-agent harness or LLM vendor. This part specifies the provider-neutral foundation—on-demand service profiles, the `AgentProvider` plugin abstraction, sandbox compilation and containment, the secret-injecting `EgressProxy`, Streamable HTTP MCP, private-by-default tunnels, multi-store app checkpoints, parallel worktree environments, pre-trusted verification browsers, structured runtime observability, and declarative team onboarding—so core or community plugins can supply individual coding agents cleanly. Where an existing subsystem owns the detailed contract (§6.2.4, §6.2.8, §7.9, §10.1, §10.2.2, §10.11.3, §10.14, §10.15), this part defines the composition and points to the owning section rather than duplicating normative text. The [roadmap](./ROADMAP.md#capability-status) tracks implementation status by capability.

---

## 24. Agent-Based Development

### 24.1 Mission, boundaries, and vendor neutrality

Lando 4 already makes local apps machine-legible from the host (§1.1, §8.11, §10.14). Running autonomous agents *safely* across real full-stack projects adds a second class of requirements: blast-radius containment, credential isolation, state rollback, parallel isolated environments, browser verification against trusted local HTTPS, private remote access, and one-command team onboarding.

Core owns the foundation and security boundaries; plugins own individual agent harnesses, tunnel providers, mail inspectors, and browser images:

- Core MUST NOT bundle, hardcode, or privilege any specific coding-agent vendor or UI (such as OpenCode, T3 Code, Claude Code, Codex, Gemini CLI, Goose, or Aider). Every coding agent integrates through `AgentProvider` (§24.3) or consumes Lando externally over CLI/MCP (§10.14).
- Core owns `ServiceProfile` selection (§6.2.4), container `egress` policy and isolation networking (§6.2.8, §10.1), sandbox synthesis and containment overlays (§24.3), the host-side `EgressProxy` (§10.15), `McpService` transports (§10.14), `TunnelService` visibility enforcement (§10.2.2), app-level checkpoints over `DataMover` (§10.11.3), worktree environment orchestration (§24.8), verification-browser trust/projection contracts (§24.9), and `app:agent:*` onboarding and status commands (§24.11).
- No capability in this part introduces a host-wide persistent Lando daemon (§14.2). Detached per-app workers (`EgressProxy` §10.15, sandbox-bridged MCP §10.14) are strictly scoped to active consuming services/sandboxes and retired when no active consumer remains, or on whole-app stop, destroy, or poweroff (§10.10.1, §10.14, §10.15).
- Every mutating or secret-bearing agent capability composes Lando's existing trust boundaries: §7.9 `HostApproval`, §9.5.1 `SecretStore`, §3.7 `RedactionService`, §10.13 `ManagedFileService`, and §12.7 `StateStore`.

### 24.2 On-demand and profile-gated services (`profiles`)

Agent sandboxes, verification browsers, local model servers, and other optional developer tooling belong in the committed Landofile so teams share one declarative definition (routes, volumes, network membership, and `destroy` cleanup), while staying off during routine `lando start`.

The normative contract for `services.<name>.profiles`, Compose `profiles` normalization, `ServiceProfileName` validation, dependency-closure refusal, `AppliedAppPlan.activeProfiles` retention on bare `restart`/`rebuild`, `LANDO_PROFILES` exclusion from `stop`, route/check exclusion for inactive profile-gated services, and `ServiceInfo.profileActive` lives in **§6.2.4**. `agent` is the canonical default profile for agent sandboxes and on-demand verification browsers.

### 24.3 The `AgentProvider` abstraction and sandbox orchestration

#### 24.3.1 `AgentProvider` plugin contract

`AgentProvider` is a replaceable plugin abstraction registered under manifest `contributes.agentProviders` (§4.2, §9.4, §9.5). Core bundles **no default `AgentProvider`**.

Each contribution descriptor declares `{ id, module, summary, capabilities, deprecated? }` (no `defaultFor` matcher: coding-agent preference is explicit user/project choice, not platform detection). `capabilities` (`AgentProviderCapabilities`) MUST truthfully declare:

| Field | Type | Meaning |
|---|---|---|
| `modes` | nonempty subset of `("tui" \| "web" \| "headless" \| "acp")[]` | Interaction surfaces the provider realizes inside its sandbox container. |
| `requiresEgressHosts` | optional `string[]` | Hostnames the provider's runtime or model client typically contacts (informational defaults for `app:agent:setup` and lint; never bypasses `egress.policy`). |
| `supportsLocalModels` | boolean | Whether the provider can target an app-network model server (for example an app-local Ollama service) under `egress: none` (§6.2.8). |
| `supportsMcp` | boolean | Whether the provider consumes Lando's sandbox-bridged MCP endpoint (§10.14, §24.5). |
| `supportsBrowser` | boolean | Whether the provider consumes Lando's verification browser endpoint (§24.9). |
| `supportsAttach` | boolean | Whether `app:agent:attach` can attach an interactive terminal or launch an agent session inside the running container. |

A loaded `AgentProvider` exports:

- `id`, `capabilities`, and an optional `optionsSchema` (`Schema.Schema<unknown>`) for provider-specific sandbox `options`.
- `resolveService(ctx: AgentServiceContext) -> Effect.Effect<AgentServiceResolution, AgentProviderError>`: a **pure Effect** (no network, provider, or filesystem IO) returning:
  - `service`: a provider-neutral `ServiceConfig` (base `lando` or `compose`, image or pinned build steps, container listen port when `web` is supported, readiness probe, working directory, non-root user).
  - `stateTarget`: optional container mount path for persistent per-app agent state (database, device pairings, downloaded runtime, session history). Core binds an isolated per-app store (`serviceStoreName("agent-state")`, keyed by `planDataId`, §6.5, §7.4) there; providers MUST NOT share credential-bearing state across apps via global caches. Note: subscription or OAuth tokens stored inside `stateTarget` are raw in-container credentials and are NOT covered by host-side `EgressProxy` secret injection (§10.15).
  - `configTarget`: optional container path where non-secret, committable project settings (for example `.lando/agents/<name>/`) bind or link safely.
  - `webEndpoint`: optional `{ port, pathPrefix?, scheme?, auth: "provider-native" | "lando-session-token" }` realized by core as a Traefik route (`agent-<name>.<app>.<router.defaultDomain>` by default) and marked `sensitive: true` (§10.2.2, §24.6). When `auth` is `"lando-session-token"`, core/router enforces a per-session authentication cookie/token plus `Origin`/`Sec-Fetch-Site` CSRF validation before forwarding, protecting unauthenticated agent web UIs from cross-origin browser requests; sensitive routes MUST also refuse publication when `router.bindAddress` is non-loopback.
  - `attachCommand` / `startCommand`: optional `CommandSpec` argv templates used by `app:agent:attach` and foreground `app:agent:start`.
  - `credentialEnvHints`: optional map from provider-expected environment variable names to `{ role, placeholderPrefix?, placeholderLength? }`. When an `egress.credentials` entry sets `placeholderEnv` matching that variable (or binds that role), core synthesizes a non-secret placeholder using the literal ASCII `placeholderPrefix` (for example `"sk-ant-lando-"`) plus random hex up to `placeholderLength` so SDK key-prefix/length validators pass while real secrets stay on the host (§10.15, §24.4).
  - `clientConfigWriter`: optional opt-in hook invoked only when the user runs `app:agent:setup` and explicitly confirms writing that provider's client configuration (§24.11); core itself never hardcodes vendor client config paths.

Selection precedence follows §4.3: explicit `agent.sandboxes.<name>.provider` (or CLI `--provider`), Landofile `agent.defaultProvider`, global `defaultAgentProvider`, then sole installed `AgentProvider`. Missing or ambiguous providers fail with `AgentProviderUnavailableError` naming how to install or select one.

#### 24.3.2 Landofile `agent:` configuration and sandbox synthesis

Top-level `agent:` in a Landofile (§7.4) declares an app's agent-development setup:

```yaml
agent:
  defaultProvider: <optional AgentProvider id>
  skills: true                     # boolean | { install?: boolean }
  mcp:
    tooling: true                  # recommended app MCP setting (host policy still gates)
    recommendedAllow: []           # suggestions surfaced by app:agent:setup; never widens host policy
    deny: []                       # app-level denials (always enforced)
  browser: false                   # boolean | VerificationBrowserConfig (§24.9)
  sandboxes:
    <name>:
      provider: <optional AgentProvider id>
      service: <optional service name; default "agent-<name>">
      profiles: [agent]            # default ["agent"]; empty [] makes it always-on
      mount: rw                    # "rw" (default) | "ro" | "none"
      working_dir: /app
      route: <optional hostname>   # default "agent-<name>.<app>.<router.defaultDomain>" when web mode
      egress:                      # §6.2.8, §10.15, §24.4; default "none" if app egress is "none", else { policy: "allowlist", allow: [] }
        policy: allowlist          # "allowlist" | "none" | "open" (or shorthand "none" | "open")
        allow: []
        allowPrivateCidrs: []      # explicit opt-in only; §7.9-approved
        credentials: []
      hostProxy:                   # narrowing-only subset of §10.10.1 host-proxy allowlist
        enabled: true
        openUrl: app-routes-only   # "disabled" | "app-routes-only" (default when egress != open) | "default"
        allow: []                  # narrowing-only subset; MUST NOT widen core allowlists
      mcp: true                    # wire app-pinned Streamable HTTP MCP bridge (§10.14, §24.5)
      browser: false               # wire verification browser endpoint into this sandbox (§24.9)
      options: {}                  # validated by the selected AgentProvider.optionsSchema
```

Synthesis and containment invariants:

- **Ordinary synthesized services (not §6.11.5 clones):** Core synthesizes each `agent.sandboxes.<name>` entry into an ordinary service inside the Landofile compilation carrier (the same decomposition model recipes use, carrying inert `sandbox` provenance, full participation in `AppPlan`, routes, storage, networks, and `lando info`, and failing planning on collision with any authored service name—never silent renaming). Sandboxes are NOT §6.11.5 `addClonedService` companions, because they own independent images, routes, isolated internal networks, and per-app state stores.
- **No `appserver` coupling:** A sandbox NEVER merges into or modifies `appserver` or another application service; its runtime versions stay independent of the app stack.
- **`.git` host-escape protection:** Even under `mount: rw`, core MUST overlay read-only binds on `.git/hooks`, `.git/config`, and (for git worktrees) the resolved shared git directory's `hooks/`, `config`, and `config.worktree` inside every sandbox container so an autonomous agent cannot plant host-executed git hooks, `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, or filter drivers. *Residual risk:* under `mount: rw`, any project file the user later executes on the host (`.envrc`, `package.json` scripts, `.vscode/tasks.json`, `Makefile`) remains agent-writable; use `mount: ro` or `scratch --fork` (§21) when stronger isolation is required. A linked worktree (§24.8) separates working files but still shares the Git repository.
- **Full-posture §7.9 `HostApproval`:** Because an agent with `mount: rw` can edit `.lando.yml`, `.lando.local.yml`, or `.lando.user.yml`, the **entire effective security posture** of every `agent.sandboxes.<name>` entry (`provider`, `profiles`, `mount`, `route`, `egress.*`, `hostProxy`, `mcp`, `browser`), the app-level `egress` default, and every sibling service's effective `egress` policy is covered by §7.9 `HostApproval`. Any edit that changes a sandbox's or sibling service's egress/security posture invalidates the stored approval digest and requires fresh host approval before the next activation.
- **Host-proxy narrowing:** `hostProxy.allow` is strictly narrowing-only relative to §10.10.1's core allowlist (it can never add banned or non-allowlisted commands). When `egress.policy !== "open"`, `openUrl` MUST be `"app-routes-only"` (default) or `"disabled"`; authoring `openUrl: "default"` alongside `egress.policy: "allowlist" | "none"` MUST fail validation with remediation, so an isolated sandbox cannot use the host browser as an egress exfiltration channel. Whenever an isolated sandbox opts into `hostProxy.enabled: true`, it MUST use per-service isolated host-proxy credentials over Unix socket or VM guest-bridge transport (§10.10.1), never the shared app-wide credential or TCP host-gateway fallback.

#### 24.3.3 Sandbox lifecycle commands

| Canonical id | Default alias | Bootstrap | Contract |
|---|---|---|---|
| `app:agent:status` | `agent:status` | `app` | Read-only status of installed `AgentProvider`s, declared sandboxes (state, routes, egress mode, recent blocked egress diagnostics, MCP/browser wiring), skills freshness, missing secrets, and pending §7.9 approvals. Default-allowed in MCP. |
| `app:agent:setup` | `agent:setup` | `app` | One-command onboarding (§24.11); verifies plugins, composes `app:agent:skills:install\|update`, checks secrets, collects §7.9 approvals, and prints canonical MCP config or invokes opt-in provider client hooks. |
| `app:agent:start` | `agent:start` | `app` | Starts one named sandbox (`[name]`, defaulting when sole sandbox exists) or `--all`, bringing up its profile-gated service, prerequisites, `EgressProxy`, and sandbox MCP bridge. Prints Traefik HTTPS URL; in foreground mode (default), Ctrl-C stops the started sandbox (explicit lifetime ownership, §22.3); `--detach` leaves it running until `agent:stop`, `stop`, or `destroy`. |
| `app:agent:stop` | `agent:stop` | `app` | Stops one named sandbox or `--all` via selected-stop semantics (§6.15), retiring `EgressProxy` when no remaining active `allowlist` service uses it (§10.15) and sandbox MCP bridge workers when no remaining active sandbox uses them (§10.14). |
| `app:agent:attach` | `agent:attach` | `app` | Attaches interactively to a running sandbox's `attachCommand` (or shell fallback) with PTY handling matching §8.2 (`app:ssh`). |

### 24.4 Sandboxed egress and host-side secret injection (`EgressProxy`)

Putting an autonomous coding agent in a container protects host files, but passing raw API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`) into container `environment:` allows any prompt-injected or defective command inside the sandbox to read and exfiltrate them. Sandboxes compose the canonical core egress policy (**§6.2.8**), fail-closed internal-only isolation network and router aliasing (**§5.4**, **§10.1**, **§10.2**), and core-owned host-side `EgressProxy` (**§10.15**), adding only sandbox defaults and provider placeholder hints:

- **Sandbox egress precedence and synthesis:** Sandbox synthesis writes the resolved policy onto the synthesized service's ordinary `services.<svc>.egress` field; all planning, capability, networking, and worker enforcement keys on `ServicePlan.egress`, never on sandbox provenance. Resolution order for a sandbox is: authored `agent.sandboxes.<name>.egress`; otherwise `"none"` when the top-level app `egress` default (§7.4) is `"none"`; otherwise `{ policy: "allowlist", allow: [] }`. An app-level `egress: open` default MUST NOT widen a sandbox to `"open"`; opening a sandbox requires authoring `egress: open` explicitly on that sandbox (surfaced in §7.9 approval and lint).
- **Provider credential placeholder hints (`credentialEnvHints`):** When an `egress.credentials` entry on a sandbox sets `placeholderEnv` matching a variable declared in the `AgentProvider`'s `credentialEnvHints` (§24.3.1), core synthesizes a non-secret placeholder using that hint's literal ASCII `placeholderPrefix` plus random hex up to `placeholderLength` so vendor SDK validators pass while the real secret stays in memory inside `EgressProxy` (§10.15).
- **Honest threat model:** Constraining only the sandbox container's own `egress` is NOT app-wide data-exfiltration prevention while sibling application services with `egress: open` execute agent-writable code from a shared `rw` mount (for example, an agent writing a script into `appserver`'s webroot and requesting it over `isolationNetwork`). Teams needing whole-app containment set top-level `egress: none` (sealing all sibling services while giving the sandbox an explicit `allowlist` for its model APIs) or combine `mount: ro` with §6.2.8's threat-model boundaries.

### 24.5 In-container and loopback Streamable HTTP MCP

Streamable HTTP MCP gives sandboxed coding agents and local HTTP MCP clients the same typed, bounded Lando control surface as stdio `lando mcp`. The full transport contract—mandatory bearer-token authentication even on `127.0.0.1`, `Host` and `Origin` validation, per-sandbox credential-to-policy binding, restricted core sandbox allowlist, hard exclusion of destructive/exec/lifecycle/worktree-mutation/share commands, rejection of `yes: true` and client elicitation on sandbox bridges, and the lifecycle-bound per-app worker model—lives in **§10.14** and **§8.2.6**.

### 24.6 Private-by-default sharing and tailnet tunnels

Remote access to an in-container agent UI MUST NOT rely on exposing unauthenticated `0.0.0.0` host ports. `TunnelService` (§10.2.2) owns `TunnelVisibility` (`"private" | "public"`), owning-identity `provider-identity` enforcement, `Host` header pinning, non-sensitive target default visibility (preserving existing `lando share` UX), and sensitive-target private defaults with explicit `--allow-public` refusal. An optional `@lando/tunnel-tailscale` plugin maps `"private"` to `tailscale serve` and `"public"` to `tailscale funnel`.

### 24.7 App-level state checkpoints (`app:checkpoint:*`)

Coding agents use Git to branch and roll back source code cheaply, but lack an equivalent primitive for stateful services (databases, Redis/Valkey persistence, MinIO/object stores, uploaded-file volumes). **§10.11.3** owns the normative contract for `app:checkpoint:{create,list,restore,remove,prune}`: snapshot-participant consistent capture (delegating SQL/SQLite to the SQL plugin and stopping/resuming generic volumes, while excluding `agent-state` stores by default so a sandbox never stops itself or snapshots in-container OAuth tokens), `SnapshotInfo` v6 prune protection, a deletion veto outside the retention budget and rechecked under the snapshot's removal lock, so neither `db:snapshots:prune` nor automatic retention deletes referenced checkpoint members, even when a prune races checkpoint creation, stop-restore-restart semantics, manifest-verified cross-owner seed admission for worktrees (`db:seed --snapshot` stays same-owner), informational Git metadata (never mutating Git), and MCP allowance (`create`/`list` default-allowed; `restore`/`remove`/`prune` destructive and excluded from sandbox bridges).

### 24.8 Parallel worktree environments (`app:worktree:*`)

Unlike ephemeral `lando scratch --fork` (§21), which copies files under `<userDataRoot>/scratch/` and destroys itself on exit/poweroff, **worktree environments** are durable, ordinary user apps backed by linked `git worktree` checkouts. Lando isolates app resources and data by default, not the Git repository.

**A linked worktree is not a trust boundary.** Use it only for trusted code. Worktrees share repository metadata, including Git configuration and hooks. A worktree container with write access to that metadata can affect later Git operations in the main checkout. A standalone clone separates repository metadata. Neither a linked worktree nor a standalone clone provides a security sandbox.

| Canonical id | Default alias | Bootstrap | Contract |
|---|---|---|---|
| `app:worktree:create` | `worktree:create` | `app` | Creates a git worktree (or adopts an existing one with `--adopt`) and configures it as an isolated Lando app: `<name>`, optional `--branch <branch>`, `--from-ref <ref>`, `--path <dir>`, `--seed-data`, `--from-checkpoint <id>`, `--copy-local`, `--start`, repeatable `--profile <p>`, `--format json`. |
| `app:worktree:list` | `worktree:list` | `app` | Lists repository git worktrees paired with Lando app name, data identity, runtime status (`active \| stopped \| uninitialized`), unfinished provisioning phase and remediation when present, routes, and connections. Default-allowed in MCP. |
| `app:worktree:destroy` | `worktree:destroy` | `app` | Destroys a worktree's Lando app (containers, routes; `--volumes` / `--purge` for storage and snapshots) and optionally removes the git worktree (`--remove-git-worktree`, refusing dirty/unmerged trees without `--force` and ALWAYS refusing the main checkout, both checked before any Lando teardown; without `--force`, also refusing before teardown when applicable init or teardown hooks could change worktree files); `--dry-run` returns `DestroyPreview` without locking the repository or mutating app or Git state. |

Contract rules:

- **Inert checkout:** Creating a new checkout MUST NOT run Git hooks, filesystem monitors or external filters, or fetch missing content. Before starting or seeding, `create` MUST publish `LANDO_GIT_WORKTREE_FILTERS_SKIPPED` when a tracked regular file selects a configured nonempty `smudge` or `process` command (`reason: "matched"`), not merely because a driver is installed. If inspection fails or exceeds its capture limit, warn with `reason: "unverified"` instead. Explain that Git LFS pointers may remain and recommend `--adopt` with a separately prepared trusted worktree. Do not disclose paths, driver names or commands in this warning. Adoption and retries that reuse a checkout MUST NOT report skipped filters.
- **Identity, routes, ports, and `.lando.local.*` hygiene:** Derives an isolated app name `<base-app>-<sanitized-worktree-slug>` (checking §7.4 collisions) and writes `.lando.local.yml` via `ManagedFileService` (§10.13). If `.lando.local.ts` already exists in an adopted worktree, `create` MUST fail with `LandofileFormConflictError` and remediation rather than overwrite it. If `.lando.local.yml` is not gitignored in the repository, `create` MUST warn clearly. Untracked `.lando.local.yml` overrides from the main checkout are NOT copied implicitly (use explicit `--copy-local`). To prevent hostname and port collisions with the main checkout, worktree apps apply the route auto-suffix rule of §21.9.2 to colliding explicit routes and use dynamic host-port assignment for colliding fixed host ports unless explicitly overridden.
  - Re-adoption without seeding MUST leave an intact managed override byte-for-byte unchanged when the app name, worktree slug, and source hostname and host-port claim sets match. An explicit `--copy-local` on repeat adoption MUST additionally match the stored settings outside the generated identity and isolation fields. A seed request for an already configured worktree, a managed override with a mismatching digest, identity, claim set, or requested copy, and a user-owned override MUST be refused without rewriting the file.
  - `--copy-local` MUST refuse a source `.lando.local.ts` before creating a Git checkout and MUST NOT evaluate it for copying. When also seeding from a checkpoint, retain mapping `!override` directives and unrelated authored settings while inserting the required database names; refuse a `!reset` or another non-mapping value at a required ancestor of a database name before creating a Git checkout.
- **Target host approval (§7.9):** For `create --start`, including seeded starts and retries, the caller's folder for the target's event steps is the canonical worktree root. Target planning and execution MUST check approvals against the same verified target directory and covered content. A matching approval saved there before adoption counts. Neither the source checkout's approvals nor `--trust-project` in the source authorize the target. A moved or replaced directory MUST NOT be accepted by taking a new identity during the operation.
- **Path containment & data seeding:** `--path <dir>` MUST target a new/empty directory (or an existing git worktree under `--adopt`), MUST NOT lie inside `.git/`, and MUST NOT overwrite unrelated files. `--seed-data` delegates catalog SQL stores to logical `db:seed --from-path` (requiring the source app running) and uses `DataMover` volume transfer for non-SQL stores; `--from-checkpoint <id>` uses §10.11.3 cross-owner seed admission on fresh worktree stores: each store is claimed and seeded before any service that writes it starts, and a store that is not fresh is refused, never overwritten.
  - Both seed modes MUST refuse a target whose selected plan uses accelerated file sync or cannot prove it uses ordinary mounts, before provisioning the target runtime. Live generic-volume copying MUST refuse unsafe source suspension when an accelerated start is pending, accelerated mounts are applied, or provider inspection reports non-ordinary or unverified file sync. That source suspension check does not apply to checkpoint reads or logical-only live seeds.
  - Under the source app lock, `--seed-data` MUST refuse an unfinished source (`staged`, `writing` or `seeded`) before provider action or creating a Git checkout. Reading a previous checkpoint and retrying only startup of a proven `seeded` target do not copy live data and remain eligible.
  - Before suspending source services or beginning target writes, prove ownership of each selected generic live source volume and settle interrupted publications (§10.11.1) under its exclusive physical lock. If recovery would require stopping a source service or cannot finish, refuse without copying and leave the target `staged`.
- **Removal preview:** `worktree:destroy --dry-run` returns `DestroyPreview` (§8.2) using the same target selection and read-only Git preflight as execution, including `--force` limits. It reports whether the checkout stays, is removed, or is forcibly removed; Git branches stay. Unlike ordinary `destroy`, it keeps named data by default. It defers hook evaluation and the final Git checks to execution and MUST say so. A preview never takes the repository mutation lock or tears down the app.
- **Removal preflight:** With `--remove-git-worktree`, `destroy` MUST check checkout identity, locks, nested worktrees, populated submodules, local changes (including ignored files), and merge status before any Lando teardown. Only the intact, generated, untracked local override is exempt from the local-file check. `--force` does not imply confirmation and cannot authorize removing the main or calling checkout. Without `--force`, `destroy` MUST also refuse, before any Lando teardown, with `AppWorktreeError` (`reason: "teardown-hooks"`) when the target's applied app has an applicable `pre-init`, `post-init`, `pre-destroy`, `pre-stop`, `post-stop`, or `post-destroy` step, because such a step could change worktree files after the checks above. A step is applicable when it is active, is not `if: false`, and is not an `ephemeral` `post-stop` step, which destroy skips. Remediation is separate: `app:worktree:destroy` without `--remove-git-worktree` and with the intended storage flags, review of the files the hooks wrote, then `app:worktree:destroy --remove-git-worktree` again; with no applied app left, no hook runs and the full removal preflight applies. A command refused at preflight changes nothing: the worktree's app keeps running, and its containers, routes, volumes, and seeded data are intact. After teardown, `destroy` MUST repeat the removal checks immediately before Git removal and MUST NOT fall back to forced removal. A file created or changed by an external writer in between fails the command with the checkout and every file in it retained; the Lando teardown, including any requested volume or snapshot deletion, has already completed. `--purge` applies to the target's volumes, snapshots, and checkpoints, never shared caches or images.
- **Retrying seeded creation:** Under the repository lock, take the two canonical app locks in path order before taking volume locks. After installing the managed override and before evaluating the target Landofile, persist a private `staged` record binding the source and target identities, source data topology, isolated name, options and profiles, resolved Git commits and registrations (including the linked admin directory and backlink), the original managed override and resolved checkpoint ID. Bind the applied source stores when available; otherwise the first applied stores must match the staged intent. Only `staged` may lack a target data binding. Bind it once, from the first selected target plan with the isolated name, before live provider checks. Store only nonsecret identity and fingerprints, never copied settings. Only the same request and unchanged bindings may reuse the checkout; never repeat checkout creation, adoption or local copying. `staged` can repeat preflight, including after target approval. Record `writing` before claiming data; an interruption there MUST NOT replay a copy or allow ordinary activation, exec, SQL clients or one-off writers. Only the seed's own hook-free database launch may precede logical import. `worktree:list` shows this phase (or `unknown` for unreadable evidence) and remediation independently of runtime status, including in structured output.
- **Seed proof:** Only `seeded` carries a proof: the exact sorted, nonempty set of physical target store names seeded by this attempt and a fingerprint of their locations, generations and completed initialization claims. A bind-mounted SQLite file has no such claim and cannot authorize a retry. Retrying `--start` requires the same store selection and applied app, with each generation and its settled claim verified again under lock. A missing, unreadable or replaced selected volume or claim MUST block the writer. Proof failures use the recorded phase's advice: retry startup without copying for `seeded`, never replay an interrupted `writing` operation.
- **Startup checkpoint events:** After all imports finish, the final `--start` and an exact verified startup retry MUST allow the target's own in-process event steps to create or restore its checkpoints. Match the active launch to the pending request, phase, applied owner, provider and data bindings. Recheck every seeded physical store's current identity and completed claim under the launcher's exclusive locks, even for a filtered checkpoint. A seed including a bind-mounted SQLite file stays `writing` until success: only the original launch has evidence of the completed import. Neither a phase alone nor the database launch before logical import grants this exception. It never permits copying live data from an unfinished source.
- **Commands during seeded startup:** A separate CLI or host-proxy runtime may execute a command in an existing service during `seeded` only after matching its applied app and data bindings and verifying the proof with metadata-only observations and initialization receipts. Inspect only the stores named in the proof, never infer membership from the plan or receipt state. An unrelated absent or uninitialized volume or undecided shared root MUST NOT block execution. This check MUST NOT acquire the launcher's volume locks, rely on environment flags, or authorize a new activation or one-off writer.
- **Unfinished seed teardown:** Stop and destroy skip applicable authored event steps with a warning while a seed is unfinished, without relaxing writer admission. When removing data without those steps requires confirmation, the prompt and `LandofileEventsSkippedError` MUST carry the warning's seed recovery advice, not a request to fix the Landofile. Remove the record on success or verified explicit data teardown, never on retained or incomplete teardown.
  - Unreadable seed evidence or a record for another root is `unknown`, not absent. Stop and destroy that keep data MUST still be able to tear down without running those steps, warn when skipping them, and preserve the record and writer restrictions. A destroy requesting volume, cache or snapshot deletion MUST fail before mutation, even without hooks or with `--yes`.
  - A fresh Git checkout may replace a `staged` request only after the prior checkout and its registration are gone and neither an applied target nor a data claim remains. This is a new request, not a retry, and never deletes the old branch.
- **Teardown receipt:** `AppWorktreeDestroyResult` MUST preserve the target's `DestroyAppResult` fields (§5.3.1) and add `path` and `removedGitWorktree`. Removing the checkout does not change an `unchanged` app outcome. All renderers MUST report actual removals and skipped resources, not infer them from `--volumes` or `--purge`.
- **Library & MCP surface:** Exposed on the apps-level runtime API (`runtime.worktrees.{create,list,destroy}`, §16.3) rather than on a single `App` handle, because creating a worktree provisions a distinct app. `app:worktree:list` is default-allowed in MCP; `create` and `destroy` are excluded from sandbox MCP bridges and require explicit allowance on host MCP.

Core [Workspaces](./workspaces.md) (`apps:workspace:*`) is separate from these commands. It runs each app from a standalone Git repository, not a linked worktree, so the app's containers never mount the project's repository, and places those apps locally or on trusted machines over SSH with resource budgets, per-container ceilings, Git transfer, and recovery. It reuses the isolated app setup above in `@lando/engine`.

### 24.9 Pre-trusted verification browser contract

Web-development agents need a real browser to verify rendered pages, capture screenshots, and inspect console/network errors against `https://<app>.lndo.site`, without fighting browser binaries or self-signed TLS errors.

- **Endpoint & service contract:** Verification browsers expose their CDP/WebDriver BiDi listener as a standard typed service endpoint (`kind: "cdp" | "bidi"`) reported in `ServiceInfo.connections` (§6.10, no separate top-level `AppInfo.browser` field). Realized either as an opt-in global service (`globalServices:`, §20) or an app-level profile-gated service (`agent.browser: true`, default `profiles: ["agent"]`); the browser image and service type ship as a plugin, never embedded in core.
- **Automatic CA trust:** Core injects Lando's `CertificateAuthority` root (§10.3) into the browser service (system CA bundle and NSS/browser policy store) so `https://<app>.lndo.site` verifies cleanly without `--ignore-certificate-errors`.
- **Network & egress containment:** The browser's CDP/BiDi endpoint MUST remain **internal-network-only** and MUST NOT be published to host loopback (`127.0.0.1`) or `0.0.0.0` by default (preventing cross-app container or local-user browser takeover). An isolated sandbox (`egress.policy: "allowlist" | "none"`) MUST use the one app-scoped verification browser (`agent.browser`), attached to the app's `isolationNetwork` (§10.1, with router route-hostname aliases, §10.2). When any consumer of `agent.browser` is isolated, the browser defaults to `egress: none`; an explicitly authored browser `egress` policy MUST be a subset of every consumer's policy (never wider than any consumer, and never `open` while any consumer is isolated), or planning fails with a validation error so the browser can never act as an egress bypass. A global verification browser (`globalServices:`) sits on the shared cross-app network and therefore serves only host callers or `egress: open` sandboxes (its CDP/BiDi listener still stays network-internal, never host-published).
- **Projection & checks:** Sandboxes with `browser: true` receive `LANDO_BROWSER_ENDPOINT`, and `CheckKind` plugins (§10.5.2) MAY consume it to implement declarative `browser` checks.

### 24.10 Agent-ready runtime observability

Rather than adding a separate monitoring daemon, Lando extends existing bounded, read-only surfaces:

- **Structured log queries (`app:logs`):** Extends `app:logs` with `--level <error|warn|info|debug>` (best-effort classifier over JSON/logfmt/common prefix lines; unclassified lines retain `level: undefined`; it extends the single §6.7 `log-severity` classifier), `--grep <pattern>` (literal substring match by default; any regex mode MUST use a linear-time engine to prevent ReDoS), and existing `--tail`, `--since`, `--service`, and `--source` (including `--source egress` for `EgressProxy` diagnostics on any `allowlist` service, §10.15). Under `--format json` and MCP, returns schema-defined `LogQueryResult` (`{ entries: LogEntry[], truncated: boolean }`, where `LogEntry` is `{ timestamp?, service, source, stream, level?, line }`) within the §10.14 128 KiB capture budget and full `RedactionService` masking.
- **App-scoped captured-mail inspection (`MailCaptureInspector`, `app:mail:list`, `app:mail:read`):** `MailCaptureInspector` is a pluggable read-only abstraction (`contributes.mailCaptureInspectors`, §4.2, §9.4, §9.5; default realized by `@lando/service-mailpit` over `HttpClient`, §10.3.2).
  - **App isolation:** When inspecting a shared global mail capture (such as global Mailpit), queries MUST filter strictly to the target app (using an app-identifying header such as `X-Lando-App` injected by the mail app-feature, or an app-local Mailpit service). When app-scoped filtering cannot be proven, an app-pinned sandbox MCP bridge MUST refuse mail reads rather than leak another app's messages.
  - **Redaction with usable local links:** `app:mail:list` (`--to`, `--subject`, `--limit`, `--format json`) returns bounded summaries; `app:mail:read <id>` (`--format json`) returns bounded headers, text body, extracted links, and attachment metadata (never raw binary attachments). Registered host/app secrets pass `RedactionService` (§3.7), while query tokens in URLs targeting the app's own local routes (`*.lndo.site` / configured app hostnames) are preserved so agents can verify signup/password-reset flows end-to-end.
- **Verification gate (`app:check`):** `app:check --format json` (§8.2.7, §10.5.2) is default-allowed in MCP as the structured verification gate (stated exception in §10.14; host-targeting `command` checks require §7.9 approval).

### 24.11 Declarative team & agent onboarding (`app:agent:setup`)

`app:agent:setup` turns a fresh repository clone into a ready human+agent workspace in one idempotent command:

1. **Plugin check:** Verifies that any declared `AgentProvider`, `TunnelService`, `MailCaptureInspector`, or browser plugin is installed and compatible; missing plugins fail cleanly with exact `lando plugin:add ...` remediation (never silently installing untrusted packages).
2. **Managed skills sync:** When `agent.skills` is enabled (or `--skills` is passed), composes the existing `app:agent:skills:install` / `app:agent:skills:update` commands (§8.2, §10.13), preserving user-adopted files.
3. **Secret verification:** Checks every `${secret:...}` reference declared in `agent.sandboxes.*.egress.credentials` (and any app/service `egress.credentials` in the app) via `SecretStore.has` (§9.5.1). In interactive mode, offers to store missing `lando://` secrets via `InteractionService` (never writing secrets to project files); in non-interactive mode, fails listing missing reference IDs and remediation.
4. **Host approval:** Collects one explicit §7.9 `HostApproval` covering the app's complete effective agent security posture (including app-level and sibling-service `egress`), respecting `--trust-project` in non-interactive runs.
5. **Client MCP wiring (vendor-neutral):** Prints canonical generic MCP configuration (`--print-mcp-config`) and lists any `agent.mcp.recommendedAllow` suggestions for the user's global `mcp.allow` (never widening host MCP policy silently). Client-specific file writing happens ONLY through an installed `AgentProvider`'s optional `clientConfigWriter` hook when explicitly confirmed via `InteractionService`.

### 24.12 Errors, events, conformance, and non-goals

**Tagged errors:**

- `AgentProviderUnavailableError`, `AgentProviderError`, `AgentSandboxError`
- `EgressProxyError`, `EgressProxyTransportUnavailableError` (§10.15; blocked outbound requests inside the detached worker are exposed as structured diagnostics via `app:logs --source egress` and `app:agent:status`, not thrown as CLI command errors)
- `AppCheckpointNotFoundError`, `AppCheckpointConflictError`, `AppCheckpointRestoreError`
- `AppWorktreeError` (worktree operation and refusal reasons); `LandofileFormConflictError` for conflicting local forms
- `BrowserVerificationUnavailableError`
- `MailCaptureUnavailableError`, `MailCaptureScopeError`

**Lifecycle events:** `pre-agent-start`, `post-agent-start`, `pre-agent-stop`, `post-agent-stop`, `pre-checkpoint-create`, `post-checkpoint-create`, `pre-checkpoint-restore`, `post-checkpoint-restore`, `pre-worktree-create`, `post-worktree-create`, `pre-worktree-destroy`, `post-worktree-destroy`. All event payloads pass `RedactionService` and exclude raw secrets and egress credentials.

**Conformance:** Every `AgentProvider` MUST pass `makeAgentProviderContractSuite` (§13.1). Core integration coverage for profiles, `.git` read-only protection, `internalNetwork` negative probes, `EgressProxy`, Streamable HTTP MCP, `TunnelVisibility`, checkpoints, worktrees, and app-scoped mail inspection is specified in §13.1.

**Non-goals:**

- Bundling or privileging a specific coding-agent harness or LLM provider inside `@lando/core`.
- Implementing an LLM router, prompt orchestrator, agent chat UI, or token-billing proxy inside Lando.
- Mutating Git working trees, branches, or commits during `app:checkpoint:restore`.
- Exposing unauthenticated agent UIs, HTTP MCP endpoints, or CDP browser ports on loopback or `0.0.0.0`.
- Adding a persistent host-wide Lando daemon to coordinate sandboxes (§14.2).

---
