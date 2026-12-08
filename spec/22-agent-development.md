# Lando v4: Agent-Based Development

> **Part 22 of 22** · [Index](./README.md)
> **Read next:** *(end of spec)*

**Agent-based development** makes AI coding agents first-class operators inside and alongside Lando environments without coupling core to any specific coding-agent harness or LLM vendor. This part specifies the provider-neutral foundation—on-demand service profiles, the `AgentProvider` plugin abstraction, sandbox compilation and containment, the secret-injecting `EgressProxy`, Streamable HTTP MCP, private-by-default tunnels, multi-store app checkpoints, parallel worktree environments, pre-trusted verification browsers, structured runtime observability, and declarative team onboarding—so core or community plugins can supply individual coding agents cleanly. Where an existing subsystem owns the detailed contract (§6.2.4, §7.9, §10.2.2, §10.11.3, §10.14), this part defines the composition and points to the owning section rather than duplicating normative text. It is authored design, not a shipped feature.

---

## 24. Agent-Based Development

### 24.1 Mission, boundaries, and vendor neutrality

Lando 4 already makes local apps machine-legible from the host (§1.1, §8.11, §10.14). Running autonomous agents *safely* across real full-stack projects adds a second class of requirements: blast-radius containment, credential isolation, state rollback, parallel isolated environments, browser verification against trusted local HTTPS, private remote access, and one-command team onboarding.

Core owns the foundation and security boundaries; plugins own individual agent harnesses, tunnel providers, mail inspectors, and browser images:

- Core MUST NOT bundle, hardcode, or privilege any specific coding-agent vendor or UI (such as OpenCode, T3 Code, Claude Code, Codex, Gemini CLI, Goose, or Aider). Every coding agent integrates through `AgentProvider` (§24.3) or consumes Lando externally over CLI/MCP (§10.14).
- Core owns `ServiceProfile` selection (§6.2.4), sandbox synthesis and containment overlays (§24.3), the host-side `EgressProxy` (§24.4), `McpService` transports (§10.14), `TunnelService` visibility enforcement (§10.2.2), app-level checkpoints over `DataMover` (§10.11.3), worktree environment orchestration (§24.8), verification-browser trust/projection contracts (§24.9), and `app:agent:*` onboarding and status commands (§24.11).
- No capability in this part introduces a host-wide persistent Lando daemon (§14.2). Detached per-app workers (`EgressProxy`, sandbox-bridged MCP) are strictly scoped to active sandboxes and retired on last sandbox stop, whole-app stop, destroy, or poweroff (§10.10.1, §10.14).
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
| `supportsLocalModels` | boolean | Whether the provider can target an app-network or global-network model server (for example Ollama) under `egress.policy: "none"`. |
| `supportsMcp` | boolean | Whether the provider consumes Lando's sandbox-bridged MCP endpoint (§10.14, §24.5). |
| `supportsBrowser` | boolean | Whether the provider consumes Lando's verification browser endpoint (§24.9). |
| `supportsAttach` | boolean | Whether `app:agent:attach` can attach an interactive terminal or launch an agent session inside the running container. |

A loaded `AgentProvider` exports:

- `id`, `capabilities`, and an optional `optionsSchema` (`Schema.Schema<unknown>`) for provider-specific sandbox `options`.
- `resolveService(ctx: AgentServiceContext) -> Effect.Effect<AgentServiceResolution, AgentProviderError>`: a **pure Effect** (no network, provider, or filesystem IO) returning:
  - `service`: a provider-neutral `ServiceConfig` (base `lando` or `compose`, image or pinned build steps, container listen port when `web` is supported, readiness probe, working directory, non-root user).
  - `stateTarget`: optional container mount path for persistent per-app agent state (database, device pairings, downloaded runtime, session history). Core binds an isolated per-app store (`serviceStoreName("agent-state")`, keyed by `planDataId`, §6.5, §7.4) there; providers MUST NOT share credential-bearing state across apps via global caches. Note: subscription or OAuth tokens stored inside `stateTarget` are raw in-container credentials and are NOT covered by host-side `EgressProxy` secret injection (§24.4).
  - `configTarget`: optional container path where non-secret, committable project settings (for example `.lando/agents/<name>/`) bind or link safely.
  - `webEndpoint`: optional `{ port, pathPrefix?, scheme?, auth: "provider-native" | "lando-session-token" }` realized by core as a Traefik route (`agent-<name>.<app>.<proxy.defaultDomain>` by default) and marked `sensitive: true` (§10.2.2, §24.6). When `auth` is `"lando-session-token"`, core/router enforces a per-session authentication cookie/token plus `Origin`/`Sec-Fetch-Site` CSRF validation before forwarding, protecting unauthenticated agent web UIs from cross-origin browser requests; sensitive routes MUST also refuse publication when `router.bindAddress` is non-loopback.
  - `attachCommand` / `startCommand`: optional `CommandSpec` argv templates used by `app:agent:attach` and foreground `app:agent:start`.
  - `credentialEnvHints`: optional map from provider-expected environment variable names to `{ role, placeholderPrefix?, placeholderLength? }`. When an `egress.credentials` entry sets `placeholderEnv` matching that variable (or binds that role), core synthesizes a non-secret placeholder using the literal ASCII `placeholderPrefix` (for example `"sk-ant-lando-"`) plus random hex up to `placeholderLength` so SDK key-prefix/length validators pass while real secrets stay on the host (§24.4).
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
      route: <optional hostname>   # default "agent-<name>.<app>.<proxy.defaultDomain>" when web mode
      egress:                      # §24.4; default { policy: "allowlist", allow: [] }
        policy: allowlist          # "allowlist" | "none" | "open"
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
- **`.git` host-escape protection:** Even under `mount: rw`, core MUST overlay read-only binds on `.git/hooks`, `.git/config`, and (for git worktrees) the resolved shared git directory's `hooks/`, `config`, and `config.worktree` inside every sandbox container so an autonomous agent cannot plant host-executed git hooks, `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, or filter drivers. *Residual risk:* under `mount: rw`, any project file the user later executes on the host (`.envrc`, `package.json` scripts, `.vscode/tasks.json`, `Makefile`) remains agent-writable; use `mount: ro`, an isolated worktree (§24.8), or a `scratch --fork` (§21) when stronger isolation is required.
- **Full-posture §7.9 `HostApproval`:** Because an agent with `mount: rw` can edit `.lando.yml`, `.lando.local.yml`, or `.lando.user.yml`, the **entire effective security posture** of every `agent.sandboxes.<name>` entry (`provider`, `profiles`, `mount`, `route`, `egress.*`, `hostProxy`, `mcp`, `browser`) plus any authored non-loopback `router.bindAddress` is covered by §7.9 `HostApproval`. Any edit that changes a sandbox's security posture invalidates the stored approval digest and requires fresh host approval before the next activation.
- **Host-proxy narrowing:** `hostProxy.allow` is strictly narrowing-only relative to §10.10.1's core allowlist (it can never add banned or non-allowlisted commands). When `egress.policy !== "open"`, `openUrl` MUST be `"app-routes-only"` (default) or `"disabled"`; authoring `openUrl: "default"` alongside `egress.policy: "allowlist" | "none"` MUST fail validation with remediation, so an isolated sandbox cannot use the host browser as an egress exfiltration channel.

#### 24.3.3 Sandbox lifecycle commands

| Canonical id | Default alias | Bootstrap | Contract |
|---|---|---|---|
| `app:agent:status` | `agent:status` | `app` | Read-only status of installed `AgentProvider`s, declared sandboxes (state, routes, egress mode, recent blocked egress diagnostics, MCP/browser wiring), skills freshness, missing secrets, and pending §7.9 approvals. Default-allowed in MCP. |
| `app:agent:setup` | `agent:setup` | `app` | One-command onboarding (§24.11); verifies plugins, composes `app:agent:skills:install\|update`, checks secrets, collects §7.9 approvals, and prints canonical MCP config or invokes opt-in provider client hooks. |
| `app:agent:start` | `agent:start` | `app` | Starts one named sandbox (`[name]`, defaulting when sole sandbox exists) or `--all`, bringing up its profile-gated service, prerequisites, `EgressProxy`, and sandbox MCP bridge. Prints Traefik HTTPS URL; in foreground mode (default), Ctrl-C stops the started sandbox (explicit lifetime ownership, §22.3); `--detach` leaves it running until `agent:stop`, `stop`, or `destroy`. |
| `app:agent:stop` | `agent:stop` | `app` | Stops one named sandbox or `--all` via selected-stop semantics (§6.15), retiring `EgressProxy` and sandbox MCP bridge workers when no remaining active sandbox uses them. |
| `app:agent:attach` | `agent:attach` | `app` | Attaches interactively to a running sandbox's `attachCommand` (or shell fallback) with PTY handling matching §8.2 (`app:ssh`). |

### 24.4 Sandboxed egress and host-side secret injection (`EgressProxy`)

Putting an autonomous coding agent in a container protects host files, but passing raw API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`) into container `environment:` allows any prompt-injected or defective command inside the sandbox to read and exfiltrate them. Lando addresses this with a core-owned, opt-in host-side **`EgressProxy`** (non-replaceable, no `egressProxies:` surface, §4.2).

**Honest threat model:** `EgressProxy` constrains the *sandbox container's own* direct outbound network connections and keeps host-injected API secrets out of the sandbox. It is NOT app-wide data-exfiltration prevention while sibling application services with open egress execute agent-writable code from a shared `rw` mount (for example, an agent writing a script into `appserver`'s webroot and requesting it over the app network). Teams needing end-to-end isolation combine `egress.policy: "allowlist"` with internal-only app networks or `mount: ro`.

Contract rules:

- **Fail-closed network isolation (`internalNetwork`):** When any sandbox declares `egress.policy: "allowlist"` or `"none"`, planning requires `RuntimeProvider.capabilities.internalNetwork: true` (§5.4—proven by a live negative IPv4/IPv6 and external-DNS probe in §13.1). Providers without it MUST fail planning with `CapabilityError` rather than starting an unisolated sandbox.
  - Under `"none"`, the sandbox joins only an internal-only network (reaching sibling app services and opted-in internal model servers, with zero internet route and no egress proxy).
  - Under `"allowlist"`, the sandbox joins the internal-only network and reaches allowed external hosts exclusively via `EgressProxy`.
  - **Router reachability without internet egress:** For `"allowlist"` and `"none"` sandboxes (and any internal verification browser sharing that network, §24.9), the router joins that internal-only network as a peer carrying network aliases for the app's published route hostnames (such as `<app>.lndo.site`). This lets isolated containers resolve and reach `https://<app>.lndo.site` directly over the internal network (bypassing external DNS and container loopback `127.0.0.1`, with `proxy.defaultDomain` in `NO_PROXY`) and lets the router forward to the sandbox's `webEndpoint` without granting the sandbox any outbound internet route or default gateway.
  - Under `"open"`, the sandbox uses ordinary app networking (surfaced in §7.9 approval and lint).
- **Per-sandbox worker transport and VM providers:** `EgressProxy` runs as a detached per-app worker under `<userDataRoot>/run/<app-id>-<root-hash>-egress/` (`0700` private dir, inheriting §10.10.1's 107/103-byte Unix socket path check and remediation). Each sandbox receives its own isolated container subdirectory and unique bearer credential (`sandboxes/<name>/{sock,credentials}`) so the worker maps `credential -> sandbox policy` authoritatively (never trusting a self-reported caller header). On macOS/Windows VM providers where Unix sockets do not cross virtiofs, `EgressProxy` MUST use the provider's guest-side bridge transport (§10.10.1); TCP host-gateway fallback is FORBIDDEN for `internalNetwork` sandboxes (unreachable without a host gateway) and MUST fail closed with `EgressProxyTransportUnavailableError`.
- **In-container loopback forwarder:** Core mounts the static Go in-container helper (§17.3) into every sandbox service regardless of base (`lando` or `compose`) and supervises its loopback forwarder bound strictly to `127.0.0.1` inside the sandbox namespace. Core injects `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (`localhost`, `127.0.0.1`, `.internal`, `proxy.defaultDomain`, and app service aliases).
- **Domain allowlist and post-resolution SSRF protection:** The worker admits HTTP requests and HTTPS `CONNECT` tunnels ONLY for exact hostnames or explicit leftmost wildcards (`*.example.com`) in that sandbox's `egress.allow`. Before dialing upstream, the worker resolves DNS on the host, checks the **resolved IP address** against the SSRF deny list (`0.0.0.0/8`, `127.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, IPv4-mapped IPv6 `::ffff:0:0/96`, multicast, and provider bridge subnets), and **pins that verified IP** for the connection to defeat DNS rebinding. Private ranges are reachable ONLY if explicitly listed in `egress.allowPrivateCidrs` (§7.9-approved). Denied requests return HTTP `403` and are recorded as bounded, redacted diagnostics exposed via `app:logs --source egress` and `app:agent:status`. Note: plain `CONNECT` tunneling for non-credentialed allowed hosts preserves end-to-end TLS and therefore cannot prevent TLS SNI/Host domain fronting on shared CDNs.
- **Host-side secret injection with ephemeral in-memory egress CA:** Each `egress.credentials` entry declares `{ host, header, prefix?, secret, placeholderEnv? }`:
  - `host` MUST be an exact lowercase hostname (wildcards forbidden). Injection happens ONLY over HTTPS (never plain HTTP).
  - Secrets are resolved by **every activation operation** that launches or relaunches a sandbox declaring `egress.credentials` (`app:agent:start`, `app:start --profile`, and bare `app:restart` / `app:rebuild` carrying `activeProfiles` forward under §6.2.4) through `SecretStore` (§9.5.1, allowing interactive prompts such as 1Password), registered immediately with `RedactionService` (§3.7), pushed to the `EgressProxy` worker over its authenticated control channel before container start, and held **in memory only** (never written to `worker.json`, `AppPlan`, container env, or disk). If a required secret cannot be resolved during activation or relaunch, the operation MUST fail closed with remediation rather than launching the sandbox with an empty credential table. Rotating a secret requires restarting the sandbox.
  - For exact hosts with credential rules, `EgressProxy` generates an **ephemeral, in-memory per-app egress CA** whose private key NEVER touches disk and is NEVER installed in any host trust store (NEVER reusing the host-trusted `mkcert` root CA of §10.3 to sign leaves for public vendor domains!). Only the ephemeral public CA cert is appended to the sandbox's `LANDO_CA_BUNDLE`; leaf certs are cached in memory only.
  - On intercepted requests, `EgressProxy` strips any placeholder header value, injects `<header>: <prefix><resolved-secret>` onto the upstream request sent through Lando's standard `HttpClient` (§10.3.2), **MUST NOT follow HTTP redirects** (passing `3xx` responses verbatim back to the sandbox so credentials can never leak across redirect targets), MUST NOT auto-retry non-idempotent requests, supports streaming SSE, WebSocket upgrades, and HTTP/2, and redacts any echoed secret value from upstream error headers/bodies returned to the sandbox.

### 24.5 In-container and loopback Streamable HTTP MCP

Streamable HTTP MCP gives sandboxed coding agents and local HTTP MCP clients the same typed, bounded Lando control surface as stdio `lando mcp`. The full transport contract—mandatory bearer-token authentication even on `127.0.0.1`, `Host` and `Origin` validation, per-sandbox credential-to-policy binding, restricted core sandbox allowlist, hard exclusion of destructive/exec/lifecycle/worktree-mutation/share commands, rejection of `yes: true` and client elicitation on sandbox bridges, and the lifecycle-bound per-app worker model—lives in **§10.14** and **§8.2.6**.

### 24.6 Private-by-default sharing and tailnet tunnels

Remote access to an in-container agent UI MUST NOT rely on exposing unauthenticated `0.0.0.0` host ports. `TunnelService` (§10.2.2) owns `TunnelVisibility` (`"private" | "public"`), owning-identity `provider-identity` enforcement, `Host` header pinning, non-sensitive target default visibility (preserving existing `lando share` UX), and sensitive-target private defaults with explicit `--allow-public` refusal. An optional `@lando/tunnel-tailscale` plugin maps `"private"` to `tailscale serve` and `"public"` to `tailscale funnel`.

### 24.7 App-level state checkpoints (`app:checkpoint:*`)

Coding agents use Git to branch and roll back source code cheaply, but lack an equivalent primitive for stateful services (databases, Redis/Valkey persistence, MinIO/object stores, uploaded-file volumes). **§10.11.3** owns the normative contract for `app:checkpoint:{create,list,restore,remove,prune}`: snapshot-participant consistent capture (delegating SQL/SQLite to the SQL plugin and stopping/resuming generic volumes, while excluding `agent-state` stores by default so a sandbox never stops itself or snapshots in-container OAuth tokens), `SnapshotInfo` v4 prune protection so `db:snapshots:prune` never deletes referenced checkpoint members, stop-restore-restart semantics, cross-owner seed admission for worktrees, informational Git metadata (never mutating Git), and MCP allowance (`create`/`list` default-allowed; `restore`/`remove`/`prune` destructive and excluded from sandbox bridges).

### 24.8 Parallel worktree environments (`app:worktree:*`)

Unlike ephemeral `lando scratch --fork` (§21), which copies files under `<userDataRoot>/scratch/` and destroys itself on exit/poweroff, **worktree environments** are durable, ordinary user apps backed by real `git worktree` checkouts so parallel coding agents can each run an isolated full-stack preview environment.

| Canonical id | Default alias | Bootstrap | Contract |
|---|---|---|---|
| `app:worktree:create` | `worktree:create` | `app` | Creates a git worktree (or adopts an existing one with `--adopt`) and configures it as an isolated Lando app: `<name>`, optional `--branch <branch>`, `--from-ref <ref>`, `--path <dir>`, `--seed-data`, `--from-checkpoint <id>`, `--copy-local`, `--start`, repeatable `--profile <p>`, `--format json`. |
| `app:worktree:list` | `worktree:list` | `app` | Lists repository git worktrees paired with Lando app name, data identity, runtime status (`active \| stopped \| uninitialized`), routes, and connections. Default-allowed in MCP. |
| `app:worktree:destroy` | `worktree:destroy` | `app` | Destroys a worktree's Lando app (containers, routes; `--volumes` / `--purge` for storage and snapshots) and optionally removes the git worktree (`--remove-git-worktree`, refusing dirty/unmerged trees without `--force` and ALWAYS refusing the main checkout). |

Contract rules:

- **Identity, routes, ports, and `.lando.local.*` hygiene:** Derives an isolated app name `<base-app>-<sanitized-worktree-slug>` (checking §7.4 collisions) and writes `.lando.local.yml` via `ManagedFileService` (§10.13). If `.lando.local.ts` already exists in an adopted worktree, `create` MUST fail with `LandofileFormConflictError` and remediation rather than overwrite it. If `.lando.local.yml` is not gitignored in the repository, `create` MUST warn clearly. Untracked `.lando.local.yml` overrides from the main checkout are NOT copied implicitly (use explicit `--copy-local`). To prevent hostname and port collisions with the main checkout, worktree apps apply the route auto-suffix rule of §21.9.2 to colliding explicit routes and use dynamic host-port assignment for colliding fixed host ports unless explicitly overridden.
- **Path containment & data seeding:** `--path <dir>` MUST target a new/empty directory (or an existing git worktree under `--adopt`), MUST NOT lie inside `.git/`, and MUST NOT overwrite unrelated files. `--seed-data` delegates catalog SQL stores to logical `db:seed --from-path` (requiring the source app running) and uses `DataMover` volume transfer for non-SQL stores; `--from-checkpoint <id>` uses §10.11.3 cross-owner seed admission on fresh worktree stores.
- **Library & MCP surface:** Exposed on the apps-level runtime API (`runtime.worktrees.{create,list,destroy}`, §16.3) rather than on a single `App` handle, because creating a worktree provisions a distinct app. `app:worktree:list` is default-allowed in MCP; `create` and `destroy` are excluded from sandbox MCP bridges and require explicit allowance on host MCP.

### 24.9 Pre-trusted verification browser contract

Web-development agents need a real browser to verify rendered pages, capture screenshots, and inspect console/network errors against `https://<app>.lndo.site`, without fighting browser binaries or self-signed TLS errors.

- **Endpoint & service contract:** Verification browsers expose their CDP/WebDriver BiDi listener as a standard typed service endpoint (`kind: "cdp" | "bidi"`) reported in `ServiceInfo.connections` (§6.10, no separate top-level `AppInfo.browser` field). Realized either as an opt-in global service (`globalServices:`, §20) or an app-level profile-gated service (`agent.browser: true`, default `profiles: ["agent"]`); the browser image and service type ship as a plugin, never embedded in core.
- **Automatic CA trust:** Core injects Lando's `CertificateAuthority` root (§10.3) into the browser service (system CA bundle and NSS/browser policy store) so `https://<app>.lndo.site` verifies cleanly without `--ignore-certificate-errors`.
- **Network & egress containment:** The browser's CDP/BiDi endpoint MUST remain **internal-network-only** and MUST NOT be published to host loopback (`127.0.0.1`) or `0.0.0.0` by default (preventing cross-app container or local-user browser takeover). An isolated sandbox (`egress.policy: "allowlist" | "none"`) MUST use an app-scoped verification browser attached to that sandbox's internal-only network (and router route-hostname aliases, §24.4) under the sandbox's `EgressProxy` policy; if multiple isolated sandboxes share one app-level `agent.browser`, core either applies the strictest egress policy among its consumers or synthesizes one browser per distinct isolation domain (never letting a browser act as an open-egress bypass!). A global verification browser (`globalServices:`) sits on the shared cross-app network and therefore serves only host callers or `egress.policy: "open"` sandboxes (its CDP/BiDi listener still stays network-internal, never host-published).
- **Projection & checks:** Sandboxes with `browser: true` receive `LANDO_BROWSER_ENDPOINT`, and `CheckKind` plugins (§10.5.2) MAY consume it to implement declarative `browser` checks.

### 24.10 Agent-ready runtime observability

Rather than adding a separate monitoring daemon, Lando extends existing bounded, read-only surfaces:

- **Structured log queries (`app:logs`):** Extends `app:logs` with `--level <error|warn|info|debug>` (best-effort classifier over JSON/logfmt/common prefix lines; unclassified lines retain `level: undefined`; it extends the single §6.7 `log-severity` classifier), `--grep <pattern>` (literal substring match by default; any regex mode MUST use a linear-time engine to prevent ReDoS), and existing `--tail`, `--since`, `--service`, and `--source` (including `--source egress` for sandbox `EgressProxy` diagnostics). Under `--format json` and MCP, returns schema-defined `LogQueryResult` (`{ entries: LogEntry[], truncated: boolean }`, where `LogEntry` is `{ timestamp?, service, source, stream, level?, line }`) within the §10.14 128 KiB capture budget and full `RedactionService` masking.
- **App-scoped captured-mail inspection (`MailCaptureInspector`, `app:mail:list`, `app:mail:read`):** `MailCaptureInspector` is a pluggable read-only abstraction (`contributes.mailCaptureInspectors`, §4.2, §9.4, §9.5; default realized by `@lando/service-mailpit` over `HttpClient`, §10.3.2).
  - **App isolation:** When inspecting a shared global mail capture (such as global Mailpit), queries MUST filter strictly to the target app (using an app-identifying header such as `X-Lando-App` injected by the mail app-feature, or an app-local Mailpit service). When app-scoped filtering cannot be proven, an app-pinned sandbox MCP bridge MUST refuse mail reads rather than leak another app's messages.
  - **Redaction with usable local links:** `app:mail:list` (`--to`, `--subject`, `--limit`, `--format json`) returns bounded summaries; `app:mail:read <id>` (`--format json`) returns bounded headers, text body, extracted links, and attachment metadata (never raw binary attachments). Registered host/app secrets pass `RedactionService` (§3.7), while query tokens in URLs targeting the app's own local routes (`*.lndo.site` / configured app hostnames) are preserved so agents can verify signup/password-reset flows end-to-end.
- **Verification gate (`app:check`):** `app:check --format json` (§8.2.7, §10.5.2) is default-allowed in MCP as the structured verification gate (stated exception in §10.14; host-targeting `command` checks require §7.9 approval).

### 24.11 Declarative team & agent onboarding (`app:agent:setup`)

`app:agent:setup` turns a fresh repository clone into a ready human+agent workspace in one idempotent command:

1. **Plugin check:** Verifies that any declared `AgentProvider`, `TunnelService`, `MailCaptureInspector`, or browser plugin is installed and compatible; missing plugins fail cleanly with exact `lando plugin:add ...` remediation (never silently installing untrusted packages).
2. **Managed skills sync:** When `agent.skills` is enabled (or `--skills` is passed), composes the existing `app:agent:skills:install` / `app:agent:skills:update` commands (§8.2, §10.13), preserving user-adopted files.
3. **Secret verification:** Checks every `${secret:...}` reference declared in `agent.sandboxes.*.egress.credentials` via `SecretStore.has` (§9.5.1). In interactive mode, offers to store missing `lando://` secrets via `InteractionService` (never writing secrets to project files); in non-interactive mode, fails listing missing reference IDs and remediation.
4. **Host approval:** Collects one explicit §7.9 `HostApproval` covering the app's complete effective agent security posture, respecting `--trust-project` in non-interactive runs.
5. **Client MCP wiring (vendor-neutral):** Prints canonical generic MCP configuration (`--print-mcp-config`) and lists any `agent.mcp.recommendedAllow` suggestions for the user's global `mcp.allow` (never widening host MCP policy silently). Client-specific file writing happens ONLY through an installed `AgentProvider`'s optional `clientConfigWriter` hook when explicitly confirmed via `InteractionService`.

### 24.12 Errors, events, conformance, and non-goals

**Tagged errors:**

- `AgentProviderUnavailableError`, `AgentProviderError`, `AgentSandboxError`
- `EgressProxyError`, `EgressProxyTransportUnavailableError` (blocked outbound requests inside the detached worker are exposed as structured diagnostics via `app:logs --source egress` and `app:agent:status`, not thrown as CLI command errors)
- `AppCheckpointNotFoundError`, `AppCheckpointConflictError`, `AppCheckpointRestoreError`
- `WorktreeEnvironmentError`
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
