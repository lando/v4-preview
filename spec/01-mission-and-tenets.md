# Lando v4: Mission, Tenets, and Non-Goals

> **Part 1 of 22** · [Index](./README.md)
> **Read next:** [02 Toolchain](./02-toolchain.md)

This part states the mission, non-negotiable tenets, core boundaries, default distribution, non-goals, and open decisions. Implementation status and release bars live only in the [ROADMAP](./ROADMAP.md); release stages never put specified work out of scope.

§1 and §14 are paired because they define what Lando v4 is and is not.

---

## 1. Mission and Tenets

### 1.1 What Lando v4 is

Lando v4 is a declarative local-development toolchain. A committed Landofile produces an identical networked environment with one command. The user promise continues; the implementation is a hard reset.

Local development remains primary. Programmable execution (§22) exposes the same environments and operations to advanced consumers without changing ordinary commands, defaults, or performance. External automation platforms are optional consumers, not prerequisites.

1. **Provider-neutral.** Runtime providers are plugins; core has no Docker dependency.
2. **Bun-native.** Bun is the runtime, package manager, test runner, process and shell substrate, file layer, and bundler. `ProcessRunner` owns argv-precise work and `ShellRunner` owns shell-shaped work (§3.4, §4.2).
3. **Effect-driven.** Side effects, failures, resources, concurrency, logging, and dependencies flow through Effect.
4. **Plug-everything.** Replaceable capabilities live behind interfaces; implementations ship as plugins where §4 declares them pluggable.
5. **Hard reset.** v3 services, v3 service inheritance, v3 recipes, legacy raw passthrough shims, and Traefik labels are not part of core; core MUST NOT execute any Lando 3 code path. The bundled decode-only `@lando/lando3` translator runs only on explicit request, never during bootstrap or `start` (§7.4.1, §9.5).
6. **CLI-and-library.** The CLI and Bun embedding hosts are peer imperative shells over the same public Effect runtime, services, schemas, errors, plugins, and events (§16).
7. **Agent-native.** AI coding agents are a first-class operator alongside humans and scripts. **Context continuity:** when work crosses a boundary (host into container, one command into another), the context an agent depends on travels with it rather than being silently dropped, under explicit security-fenced policy. **Machine-legibility:** commands expose structured results, observable operations, and tagged failures with remediation rather than requiring prose scraping. When a choice would force an agent to parse human output or lose state at a boundary, prefer the legible, state-preserving approach.

### 1.2 Architectural tenets

These tenets are non-negotiable and reviewable on every PR.

| Tenet | Contract |
|---|---|
| **Functional core, imperative shell** | Business logic is pure Effect; filesystem, process, network, and terminal effects live behind services. CLI and library hosts are imperative shells. |
| **Type-driven design** | Effect Schema defines public contracts and TypeScript types are inferred from it. |
| **Tagged errors only** | Core failures are `Schema.TaggedError` values with machine `_tag` and required, nonblank actionable remediation on decoded values and the wire, not thrown generic exceptions. CLI and MCP presentation boundaries normalize unexpected defects to `LandoInternalError` and keep a tagged error that surfaced as a defect under its own tag and remediation; normal failure output never prints stacks. |
| **Resource-safe by construction** | Handles, locks, files, ports, networks, and subprocesses are acquired in `Scope` with an explicit lifetime owner. Acquisition-local resources finalize on failure or interruption; established user and global app resources stay app-owned (§6.7) until their owning lifecycle ends. |
| **Capability before plan, plan before action** | Providers declare capabilities; planning validates intent; providers execute only valid plans. |
| **Performance is a feature** | Published p95 end-to-end, first-paint, and hot-path budgets in §2.1 are release contracts; embedding hosts that reuse one `LandoRuntime` across sequential operations are held to the same hot-path budgets (§16.3). Streaming render, bytecode, statically declared bootstrap tiers, lazy services, bounded caches, efficient event dispatch, concurrency, and runtime reuse remain mandatory where their owning sections specify them. Regressions are release-blocking. |
| **Hot path stays hot** | Tooling commands that do not need full app init MUST run from cached plans without provider contact. |
| **Disconnectable local dev** | Lando MAY use the network during install, setup, update, app-dependency materialization, and app build. After a successful app build, routine local-dev commands MUST run from local caches and artifacts unless the user's app or tooling explicitly needs the internet. |
| **Pluggable beats configurable** | Prefer interfaces and plugins for differing implementations; flags tune one implementation. |
| **Bun first, Node last** | Use Bun primitives; Node compatibility APIs require narrow adapters or plugin necessity. |
| **Native CLI dispatcher for UX, Effect for logic** | One native registry and dispatcher own argv, discovery, help, and source/compiled dispatch; command execution crosses into Effect. OCLIF is not a shipping engine (§8.4.1). |
| **Library-grade public API** | CLI-consumed services, Layers, schemas, errors, and events are versioned exports for embedding hosts. |
| **Agent-native dev environment** | Context continuity is explicit and security-fenced; user-facing surfaces MUST be structured and agent-drivable. A screen-scraping-only surface is a defect. |

### 1.3 Core boundaries

Core owns:

- Landofile and global-config discovery, merge, normalization, validation, schema publication, and environment overrides (§7).
- The provider-neutral authoring translation pipeline and managed writes, but no external-format translator implementation (§7.4.1, §12.4).
- Plugin discovery, validation, dependency resolution, and contribution registration (§9).
- The native command registry, routing, help/manifest generation, and CLI-to-Effect boundary (§8.4.1).
- Provider-neutral planning, app lifecycle orchestration, provider selection, subsystem contracts, and caches (§3–§12).
- The public embedding API, including runtime factories, services, schemas, errors, and event payloads (§16).
- Opt-in composition of environments, operations, and explicit lifetime ownership (§22).
- Global-app identity, lifecycle, CLI, plugin enablement, and required-service integration; plugins own contributed services (§20).
- Scratch-app identity, scoped lifecycle, isolation transforms, registry, and orphan cleanup; plugins MAY contribute inputs, not scratch ownership (§21).
- Workspaces placement, resource admission, per-container ceiling application, SSH peer protocol, Git bundle/patch transfer, recovery, and built-in `apps:workspace:*` commands ([Workspaces](./workspaces.md), §24.8); runtime execution, agent sandboxes, and private tunnels remain pluggable (§4).
- Container egress isolation (`egress`, `internalNetwork`, and the host-side `EgressProxy`, §6.2.8, §10.1, §10.15) and the agent-based development foundation: service profiles, `AgentProvider` registration and sandbox compilation, Streamable HTTP MCP, sensitive-target tunnel visibility, app checkpoints over `DataMover`, parallel worktree environments, verification-browser trust/projection, and onboarding (§24).
- The embedded Bun user surface, its allowed verbs, redaction, recursion, and host-proxy policy (§2.1, §8.2.4, §10.10).
- The canonical service-type catalog and recipe set. Recipes MUST decompose into ordinary Landofile data with inert provenance (§6.12, §8.8).

Core does not own:

- Docker, Podman, Lima, OrbStack, Hyper-V, WSL, BuildKit, or other host-runtime integration.
- Traefik configuration, proxy labels, or proxy daemon lifecycle.
- mkcert, dockerode, dockerfile generators, Compose binaries, or provider-specific runtimes.
- v3 execution, resource adoption, state import, retired image emulation, or Lando 3 binary management.
- Hoster-specific synchronization: vendor APIs, vendor tools, environment models, and credential formats belong to `RemoteSource`, `Dataset`, and `InitSource` plugins. Core owns only the generic orchestration, `CodeSync`, setup, and tool-execution contracts of §10.12 and §8.8.13.
- Specific coding-agent harnesses, LLM routers, or agent chat UIs: individual coding agents belong to `AgentProvider` plugins (§24.3); core owns only the vendor-neutral sandbox, egress, MCP, checkpoint, worktree, and observability foundation (§24).

Core and the bundled Lando 3 translator MUST NOT adopt v3 containers, volumes, networks, state, custom basename settings, images, helpers, environment, or execution order, or download/manage a Lando 3 binary. The Lando 3 translator MUST NOT perform hoster synchronization; generic orchestration delegates vendor behavior to §10.12 plugins. Explicit custom-name settings are diagnosed only.

### 1.4 Default distribution

Bundled plugins remain separate packages governed by the public plugin contract.

| Concern | Reference implementation | Runtime status |
|---|---|---|
| Managed runtime | `@lando/provider-lando` | Bundled default, optional |
| System Docker / Podman | `@lando/provider-docker`, `@lando/provider-podman` | Optional |
| Canonical `lando4` translation | `@lando/lando4` | Bundled, two-way; explicit conversion and encoding for declared refresh (§7.4.2) only. MUST depend only on `@lando/sdk` and MUST NOT participate in discovery/ordinary loading. |
| Lando 3 conversion | `@lando/lando3` | Bundled, decode-only, explicit-only; also contributes the read-only `lando3-leftovers` / `lando3-shadow` doctor checks (§10.9); MUST depend only on `@lando/sdk` and `@lando/paths` and MUST NOT participate in normal bootstrap |
| Proxy / CA | `@lando/proxy-traefik`, `@lando/ca-mkcert` | Optional |
| Service base | `@lando/service-lando` | Required for `type: lando`. Contributes the `profile:list` and `profile:show` commands (§8.2.9). |
| Logger | Built-in Effect logger | Always available |
| Renderer | `@lando/renderer-lando` | Bundled default |
| Notifications | `@lando/notify-lando` | Bundled optional policy plugin |
| Whole-file templates | `lando`, `@lando/template-mustache` | Core default; bundled optional Mustache |
| File sync | `@lando/file-sync-mutagen` | Bundled; selected for slow bind mounts |
| Global mail capture | `@lando/service-mailpit` | Bundled optional |
| Scheduled jobs | `@lando/schedule` | Bundled. Contributes the `schedule.compile` AppFeature and the `schedule:list` and `schedule:run` commands (§6.2.2, §8.2.8). It creates schedule sidecars only for services with a non-empty `schedule` and MUST NOT add a host scheduler or host daemon. |

The built-in `providerExec` and `host` ToolingEngines and the `lando` expression/template engine are always available; plugin selection remains replaceable where §4 permits it.

The default managed provider MUST work without pre-existing Docker or Podman. After install/setup/materialization/build, routine local development MUST remain offline-capable; telemetry and update checks are best-effort.

| Form | Audience | Contract |
|---|---|---|
| **Single-binary CLI** | End users | Bytecode-enabled compiled `bin/lando.ts` through the mandatory §17.3 wrapper. |
| **Library package** | Bun embedding hosts and package-manager users | Version-matched ESM entry points; `package.json#bin` exposes `lando`. |

The forms ship from the same source at the same version and MUST NOT drift.

---

## 14. Non-Goals and Open Decisions

### 14.1 Non-goals

- v3 execution/emulation, automatic conversion, resource adoption, legacy state import, retired image manufacture, or Lando 3 binary management.
- Hoster-specific synchronization logic in core; §10.12 specifies generic orchestration, not a core vendor connector.
- Docker Compose as core's runtime model; only the documented input subset is supported (§7.4).
- Required Traefik or Docker implementations.
- Built-in Kubernetes, plugin sandboxing, registry push workflows, or core SQL helpers.
- Bundled file-sync engines beyond Mutagen (`passthrough` is a no-session policy, not an engine), or file-sync-owned TCP/UDP forwarding (§10.6).
- Copy-on-write scratch isolation, scratch fleets, fork-source hot reload, or scratch apps as expression sources (§21.15).
- Foreign automation dialects/protocols and the execution-platform features excluded by §22.1.
- Bundling or privileging a specific coding-agent harness or LLM provider in core, mutating Git during checkpoint restore, or exposing unauthenticated agent UIs, HTTP MCP endpoints, or CDP/BiDi browser ports on loopback or `0.0.0.0` (§24.12).

### 14.2 Open decisions

No product decisions are open.

Resolved decisions remain: setup is explicit guided opt-in; host SSH-agent forwarding is opt-in per app through a per-app relay, never a raw host socket bind into every service; the schema-backed Compose subset is authoritative; OCLIF is removed from shipping dispatch; persistent plugin grants are explicit, non-expiring, listable and revocable, while Git trust is per install (§9.6); source and compiled modes share one native dispatcher; telemetry has an event inventory gate, allowlisted redaction, a retention policy, and a `telemetry.enabled` switch; command output routes through `Renderer` with renderer config and an enforced output boundary; an app-step build result is reusable only in the container that ran the step, so stop and bare restart rerun app steps in the new containers (§6.13.5).

The following extension constraints apply without committing to an implementation schedule:

| Capability | Constraint |
|---|---|
| Persistent local agent | The runtime is transactional with no shared daemon/socket, but runtime, caches, and Scopes MUST permit future warm IPC ownership. No core code may assume one process per command in a way that prevents holding state across calls (e.g. argv stored in module-global mutable state, caches pinned to `process.pid`). The per-app host-proxy worker (§10.10) is not this agent and MUST NOT be relied on as a long-lived runtime cache. |
| Explicit `depends_on: ["global:<service>"]` | Add only if usage proves `AppFeature.requires.globalServices` plus explicit global start is insufficient. |
| Service-type `topLevelAlias` enforcement | Enforce once the tooling schema lifts the current catalog-wide rejection of `topLevelAlias` (§6.11, §8.5). |
| OS-keychain credential backend | Add a keychain-backed writable `SecretStore` (macOS Keychain, Windows Credential Manager, Secret Service) as a peer of the file-backed `lando` store once its threat model (§9.5.1) proves insufficient; the file store stays the default until then. |
| Windows credential ACL and agent interoperability | Before the first bundled hoster connector ships, demonstrate owner-only ACL enforcement for `<userDataRoot>/secrets/` and named-pipe agent interoperability for host `git` on Windows (§9.5.1, §10.4). |
| Hoster code push | Core moves code only by pull and switch (§10.12.1). Add a core code-push contract only if two or more bundled connectors need the same commit-and-push semantics. |
| Tethered sessions | Require §10.12.5 interactive-only entry, stopped-app ownership, revocable forwarding, and no production/staging/unknown/protected targets or persisted opt-in. Unsupported revocation MUST be refused. Relaxing a constraint requires a recorded threat-model review. |
| Go framework presets (Echo, Fiber) | Go has no framework presets and rejects `framework:` (§6.12.2) because it already projects `PORT` to any application. Add a Go framework preset only when there is a real framework-specific default or integration, not an alias for `none`. |
