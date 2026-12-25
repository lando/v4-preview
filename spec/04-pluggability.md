# Lando v4: Pluggability Catalog

> **Part 4 of 22** · [Index](./README.md)
> **Read next:** [05 Runtime Providers](./05-runtime-providers.md)

This part is the master contract index for replaceable abstractions, selection, registration, and conformance.

---

## 4. Pluggability Catalog

### 4.1 Pluggability principles

1. A service tag and its Schema-defined interface are the only way core consumes a capability.
2. Implementations are Effect Layers composed into the runtime Layer built by `makeLandoRuntime` at the imperative shell.
3. Plugin manifests register implementations; core wires their Layers.
4. Selection is config- or capability-driven, never import order or filesystem position.
5. A plugin replaces an abstraction in full. Cross-cutting behavior composes Layers explicitly; partial overrides do not exist.

### 4.2 The catalog

| Abstraction | Service tag | Default | Swap mechanism |
|---|---|---|---|
| Containerization | `RuntimeProvider` | `@lando/provider-lando` | `providers:`; select by app `provider:` or global `defaultProviderId`. One provider is selected per app. A contribution MUST supply `id`, `make`, `appliedPlans`, `appliedStateInventory`, and `readAppliedPlanStrict`; `resourceOwnership` and `declaredCapabilities` are optional (§5.3.1). Host changes setup needs come from the provider's optional read-only `planHostChanges` proposals, applied by its `setup` through the run's `HostChangeApplier` (§10.8). |
| File sync | `FileSyncEngine` | No engine on native providers; bundled `@lando/file-sync-mutagen` eligible for Windows prepared-volume targets | `fileSyncEngines:`; required support metadata gates eligibility independently of preference: global `defaultFileSyncEngine` → matching eligible `defaultFor` → sole eligible implementation (§4.3). No eligible automatic candidate means ordinary binds; explicit unsupported choices and ambiguity fail with `FileSyncSelectionError`. `passthrough` is a reserved no-session policy, not an engine; `appMount.accelerate: false` opts one service out. Neither ordinary path acquires an engine. Landofiles MUST NOT name an engine id. Engines MUST use provider ports and preserve lifecycle/scope semantics (§3.5, §5.4). |
| Tooling execution | `ToolingEngine` | Core `providerExec` and `host` | `toolingEngines:`; per-step/task/default/Landofile/global selection (§8.6). Core ids MUST NOT be replaced; implementations MUST pass the tooling-engine contract suite (§13.1). |
| Template rendering | `TemplateEngine` | Core `lando`; bundled `mustache` whole-file engine | `templateEngines:`; explicit `engine`, extension, Landofile `defaultTemplateEngine`, then global config (§7.3.2). Only `lando` interpolates Landofile string values. |
| Console logging | `Logger` | Effect logger, quiet unless configured; TTY-pretty or JSON | `loggers:`; select by `--log-level`, `LANDO_LOG_LEVEL`, or `logLevel`; `--debug` raises the floor. |
| Output rendering | `Renderer` | `lando`, `plain`, `json`, `verbose` | `renderers:`; `--renderer`, `LANDO_RENDERER`, global `renderer:`, then the bundled `lando` default (§8.9). Event consumers MUST receive stderr-only narration IO; `output.document(doc, options?)` renders declarative `@lando/sdk/ui` documents (`options.plain` fallback when undecorated). Implementations MUST pass `makeRendererContractSuite` / `runRendererContract` from `@lando/sdk/test`, exercised in each implementation's owning package (§13.1). |
| Schema validation | `SchemaValidator` | Effect Schema | Reserved and not user-swappable. |
| Config translation | `ConfigTranslator` | `lando4` decode/encode, `recipe` decode, bundled `lando3` decode-only | `configTranslators:`; explicit `app:config:translate`, `app:config:explain`, `app:config:migrate`, `apps:init`, or the §7.4.2 refresh phase for declared `translate:` entries whose translator is `refreshable`. Never discovery or normal loading. Implementations MUST pass the config-translator contract suite (§13.1). |
| CLI framework | `CommandFramework` | Native shared command registry/dispatcher (§8.4.1) | Replaceable, though not recommended; `@effect/cli` adapters are permitted. |
| Filesystem | `FileSystem` | `Bun.file`/`Bun.write` | Replace for sandbox or remote filesystem use. |
| Process execution | `ProcessRunner` | `Bun.spawn` | Replace for telemetry, sandbox, or dry-run. It remains argv-precise and MUST NOT imitate `ShellRunner` (§3.4). |
| Shell execution | `ShellRunner` | Embedded Bun Shell through an embedded `bun exec` self-spawn | `shellRunners:`; replace for audited, dry-run, or sandboxed shell behavior. It MUST NOT imitate `ProcessRunner` (§3.4). |
| Outbound HTTP | Effect `effect/http` `HttpClient` (§3.4) | `@lando/http-client` `layer`, the single Lando-owned host-side egress boundary | `httpClients:` (`HttpClientContribution`: `id`, `module`, `enabledByDefault`, `summary`, `deprecated`; no capability discovery, the standard client surface is fixed); replacements provide the same Effect `HttpClient` tag and MUST preserve proxy/CA trust, scheme policy, redaction, cancellation, and stall deadlines, and route all Lando-owned host-side egress (§10.3.1–§10.3.2). |
| Verified downloads | `Downloader` | `@lando/http-client` downloader `layer` over `HttpClient`, `CacheService`, and `FileSystem` | `downloaders:`; bytes MUST flow through resolved `HttpClient`; checksum, containment, redaction, and atomic-write guarantees MUST remain (§10.3.3). |
| Privilege escalation | `PrivilegeService` (`credentialStatus`, scoped `openSession`, one-off `elevate`, typed `PrivilegeError`) | POSIX `sudo` on Linux, WSL, and macOS; Windows reports `PrivilegeUnavailableError` | Replace for `pkexec`, `polkit`, `doas`, UAC, or custom credential flows. Replacements MUST NOT prompt in a non-interactive invocation. |
| CA / certificates | `CertificateAuthority` | `@lando/ca-mkcert` | `certificateAuthorities:`. Optional read-only `planHostChanges` proposes trusting the root in the system store as a §10.8 `HostChange`, so setup's consent covers it. |
| Router / routing | `RouterService` | `@lando/proxy-traefik` with id `traefik` | `routerServices:`. Optional `routeAuthorities` reads the current authorities for a full publication table without mutation and agrees with `applyRoutes` for the same acquisition. Optional read-only `planHostChanges` proposes the host changes router setup would make (the socket helper) as §10.8 `HostChange`s, so setup's and `lando doctor --fix`'s consent covers them. |
| Tunnels / sharing | `TunnelService` | No always-on default; optional plugins (including private tailnet and public tunnel providers) | `tunnelServices:`; explicit `--provider`, Landofile/global default, then sole implementation supporting the resolved visibility. MUST declare `visibilities` (`private`, `public`) and `identityAuth`, honor sensitive-target private defaults and owning-identity scoping, pin forwarded `Host` headers, use `HttpClient`, `Downloader`, `ProcessRunner`, and `StateStore` as specified, MUST NOT move app data, and MUST pass its contract suite (§10.2.2, §13.1). |
| Coding-agent sandbox | `AgentProvider` | No bundled default (plugin-only) | `agentProviders:`; explicit sandbox `provider`, Landofile `agent.defaultProvider`, global `defaultAgentProvider`, then sole installed implementation (§4.3, §24.3; no `defaultFor` matcher). Pure `resolveService` Effect returning provider-neutral `ServiceConfig`, isolated per-app state storage, optional `webEndpoint` auth declaration, and truthful capabilities; MUST NOT embed raw secrets in plans and MUST pass its contract suite (§24.12, §13.1). |
| Mail capture inspection | `MailCaptureInspector` | Bundled `@lando/service-mailpit` when active | `mailCaptureInspectors:`; explicit binding, service-type default, then sole active implementation (§4.3, §24.10). Read-only HTTP inspection over `HttpClient`, app-scoped filtering, bounded/redacted message projection. |
| Remote data sync | `RemoteSource` | No assumed bundled source; authored orchestration contract (§10.12) | `remoteSources:`; remote request, configured source, then sole implementation. MUST declare per-kind access/preference, resolve exact units per operation, enforce §10.12.8, and pass §13.1. Optional members/catalogs express tunnel and operation support. |
| Dataset | `Dataset` | Bundled `dotenv` plugin for `config`; no assumed bundled database/files/blob implementation | `datasets:`; binding id, service-type default, then sole implementation per kind. MUST use `DataMover`, stream scoped client capture, preserve private config landing, never move code, and pass §13.1. |
| App check kind | `CheckKind` | Built-in `http` over `HttpClient`, `command` over `RuntimeProvider.exec`/`ShellRunner`, `tcp` | `checkKinds:`; a kind observes only and declares its observation schema; judging stays declarative (§10.5.2). Implementations MUST pass the check-kind contract suite (§13.1). |
| App check profile | No service tag | Built-in router and web-server page rules | `checkProfiles:`; named declarative rule sets and checks, resolved into `CheckPlan` at plan time (§10.5.2). |
| Host maintenance | No service tag | Plugin-only | `hostMaintainers:` on the plugin module; each entry MAY supply `teardown` (stop host processes the plugin owns at `lando poweroff` and uninstall, and report `idle`, `stopped`, or `running` with the executable and, when known, the PID; a process that was signalled but has not exited is `running`) and `uninstall` (`plan` and `execute` for host-global artifacts the plugin installed). `plan` receives the host-change receipts its plugin recorded; a step that runs privileged commands declares them as its `change` (and the `receiptId` it undoes), whose consent gates `--undo`, and `execute` receives a `run` step runner limited to those declared steps instead of raw elevation. Engine uninstall merges planned steps under their contributor, rejects duplicate or built-in ids, executes only steps it planned, never falls back to generic path removal, honors `preserveOnKeepData`, and runs them before the data root is deleted (§8.2). |
| Doctor diagnostics | `DoctorService` | Core app/provider checks | `doctorChecks:`; checks receive `DoctorCheckContext` and MUST pass the doctor-check contract suite (§10.9, §13.1). |
| Plugin source | `PluginSource` | npm registry and Git (§9.6) | `pluginSources:`; implementations MUST pass the plugin-source contract suite (§13.1). |
| Init source | `InitSource` | Built-in `cwd`, `git`, and `tarball` | `initSources:`; selected by `apps:init --source`. Implementations supply prompts, source auth, dynamic choices, and locators only; core acquires and commits, and implementations MUST pass the init-source contract suite (§8.8.13, §13.1). |
| Template step kind | `TemplateStepKind` | Built-in step kinds (§23.7) | `templateSteps:`; trusted host code with a pure `plan` and a `run`; implementations MUST pass the template-step contract suite (§23.14, §13.1). |
| Template choice source | `TemplateChoiceSource` | Plugin-only | `templateChoices:`; returns bounded choices for a question (§23.5). |
| Service type | `ServiceType` | Bundled canonical catalog (§6.12.1) | `serviceTypes:` adds or replaces types under collision rules. A resolver can contribute argv launchers through `ServiceTypeResolution`, not a separate registry (§6.11). |
| Service feature | `ServiceFeature` | Plugin-only | `serviceFeatures:`; optional `declareEndpoints` returns `EndpointDeclaration.Encoded` entries from immutable service facts. Core strictly decodes them once as input to endpoint normalization (§6.11.0). |
| App feature | `AppFeature` | Plugin-only | `appFeatures:`; selector-driven, app-scoped, and idempotent. Optional `declareEndpoints` returns the same encoded declarations keyed by selected service and uses the same selection facts as `apply` (§6.11.4). |
| Global service | No service tag | Plugin-only | `globalServices:` contributes `ServiceConfig`; owner-scoped policy in `<userConfRoot>/global.config.yml` applies an individual override, package policy, then the recorded initial default. `meta:global:enable`/`meta:global:disable` change intent; `meta:global:reconcile` preserves it (§20). |
| Route filter | `RouteFilter` | `requestHeader`, `responseHeader`, `redirect`, `stripPrefix`, `addPrefix` (`RouteFilterKind`) | `routeFilters:`; authored and plan filters use `kind`; implementations MUST pass the route-filter contract suite (§13.1). |
| Telemetry | `Telemetry` | Core collector, enabled by default | Sinks compose only through Telemetry and MUST honor disablement. |
| Update channel | `UpdateService` | Registry-channel updater | Replace for air-gapped or vendor-managed distributions. |
| Secret store | `SecretStore` | `env` (default bare ids), `lando` (persistent writable), `1password` (exclusive `op` owner) | `secretStores:`; schemes route to their owner, bare ids to `defaultSecretStore`. Contract includes ids-only `list` and metadata-only `describe`; writable stores add `put`/`remove`. `lando` is the only bundled persistent writable store (§9.5.1). |
| Interaction / prompts | `InteractionService` | Core implementation `layer`; CLI `auto`, library `non-interactive` | `interactionServices:`; replace for CI, recording/test, or GUI hosts. Secret redaction, answer precedence, non-interactive failure, and the interaction contract suite are mandatory (§8.10, §13.1). |

`EmbeddedAssetService`, `StateStore`, `PathsService`, `RedactionService`, the `@lando/sdk/probe` primitive, `DataMover`, `CodeSync`, `ManagedFileService`, the engine-provided `VolumeReceipts` port, and the private Bun self-execution wrapper (§2.1, §3.4, §8.2.4) are intentionally absent. Healthcheck execution is also not a plugin seam: probe execution follows the selected provider, with service probes through `RuntimeProvider.exec`, host probes through `ShellRunner` or `ProcessRunner`, and HTTP/TCP probes through the mounted helper argv (§10.5.1). Tests and embedding hosts may override services where documented, but plugins cannot replace these architecture, state-integrity, path, redaction, retry, data-movement, or working-tree-integrity invariants. No `stateStores:`, `redactors:`, `probes:`, `dataMovers:`, `managedFiles:`, `volumeReceipts:`, or `bunSelfRunners:` contribution surfaces exist. Plugins receive namespaced `StateBucket` and managed-file access through `LandoPluginContext` (§9.8). Replaceable output surfaces (renderers, telemetry sinks) and provider data planes MUST compose the canonical invariants and MUST NOT weaken them. No replaceable plan emitter exists: a service plan's only physical lowering is the shared container create request (§5.5).

The host proxy (§10.10) and container egress proxy (`EgressProxy`, §10.15) are also intentionally absent and core-owned: their detached per-app dispatchers are unreachable by in-process overrides, own the authentication/allowlist/secret-injection/containment boundaries for container re-entry into Lando and isolated container outbound traffic, and have no concrete replacement need. They have no public replaceable service tag or plugin contribution surface.

Core owns generic pull/push/switch orchestration and `CodeSync`; installed source and Dataset plugins supply the data plane, including the bundled `dotenv` plugin (§10.12). Neither `CodeSync` nor the scope-local `lando-session` secret store is a plugin replacement surface. Implementation status is tracked in `ROADMAP.md`.

`ExecutionSessionService` is core-owned and non-replaceable. Consumers use its SDK contract through existing command/tooling contributions; no new manifest family is introduced (§22).

### 4.3 Selection precedence

When an abstraction has multiple implementations, precedence is:

1. Explicit per-context choice.
2. Landofile global choice.
3. Global config, including `<userConfRoot>/config.yml`.
4. Plugin `defaultFor` capability/platform matchers.
5. Sole installed implementation.
6. Tagged failure naming the missing abstraction and suggested plugin.

Router selection has no Landofile implementation choice: global `defaultRouterService` takes precedence over a unique `defaultFor.platform` host-family match, then a sole installed router. Planning and runtime registration MUST use the same selection rules. Router selection at planning reads manifests only; its identity and static global-service requirements participate in the cached-plan inputs (§10.2). When no router can be selected, planning MUST still succeed with no recorded router identity; the runtime router registry owns and reports the selection failure.

No selection may depend on import or discovery order, and no abstraction may prefer an implementation by brand name. File sync has no per-context or Landofile engine choice (rules 1 and 2 do not apply). Eligibility requires the current host family in `supports.platform`, provider `fileSyncTargets: prepared-volume`, `two-way-safe` mode, and exclusion-pattern support. The provider target requirement applies to every accelerated engine, not an optional engine declaration. A `defaultFor` preference MUST NOT confer eligibility. Automatic selection considers eligible engines only: one matching default wins, otherwise a sole eligible engine wins. No eligible engine produces ordinary binds with `no-compatible-engine`; multiple matching defaults or multiple remaining eligible engines fail deterministically with `FileSyncSelectionError` and remediation.

When host policy is evaluated, an explicit non-`passthrough` id MUST be installed and eligible before ordinary-mode fast paths, including native providers. A valid explicit choice does not force native acceleration. Native automatic policy and global `passthrough` acquire no engine and probe no tools; an app with no app mounts or only opted-out app mounts need not select an engine, and a scratch app on a slow provider never does (§6.4). The engine-local `FileSyncPolicy` owns candidate metadata, selection inputs, and recorded app/service facts for planner, setup, and doctor. Consumers MUST NOT rebuild independent candidate lists. Standalone planners supply explicit policy/resolver layers at composition, and the planner layer captures its dependencies so its public methods need no ambient services.

Secret stores add one rule ahead of this list: a `${secret:...}` reference that carries a scheme (`op://...`) is owned by the store declaring that scheme, and only bare ids fall through to `defaultSecretStore` (explicit runtime option, then global config, then the bundled `env` store). Schemes are unique across installed plugins; a duplicate fails bootstrap rather than picking a winner. The reserved owners of `op`, `lando`, and `lando-session` remain fixed even when unavailable (§9.5.1).

### 4.4 Manifest contributions

Every contribution is declared under manifest `contributes:` (§9.4). Specified contribution keys include `commands`, `providers`, `fileSyncEngines`, `toolingEngines`, `templateEngines`, `loggers`, `renderers`, `rendererPanels`, `configTranslators`, `shellRunners`, `httpClients`, `downloaders`, `certificateAuthorities`, `routerServices`, `tunnelServices`, `agentProviders`, `mailCaptureInspectors`, `remoteSources`, `datasets`, `checkKinds`, `checkProfiles`, `doctorChecks`, `pluginSources`, `initSources`, `templates`, `recipes`, `templateSteps`, `templateChoices`, `serviceTypes`, `serviceFeatures`, `appFeatures`, `globalServices`, `routeFilters`, `interactionServices`, `secretStores`, and `messages`.

Descriptors name an `id` and MAY declare `module`, `defaultFor`, `capabilities`, `extensions`, `inputKinds`, or `tags` as their abstraction's schema permits. A `contributes.fileSyncEngines` entry is a `FileSyncEngineDescriptor`: `capabilities` and `supports` are required and planning-sensitive. `supports.platform` is a nonempty list of host families (`linux`, `darwin`, `win32`). `module` is optional when the plugin's contribution map supplies the `{ make(ctx) }` factory. Separate preference metadata `defaultFor` has typed dimensions `platform` and `bindMountPerformance` (`native`, `slow`); nonempty dimensions AND together, alternatives within one dimension OR, and an absent or empty matcher nominates nothing. The id `passthrough` is reserved and MUST NOT be contributed. Capability manifests retain the keys `verbs`, `offlineOnly`, `streaming`, `upload`, `offlinePolicy`, `schemes`, `atomicFileWrites`, `checksumAlgorithms`, `offlineCache`, `progressEvents`, `bindMountPerformance`, `modes`, `remoteAgentDeployment`, `exclusionPatterns`, `conflictReporting`, `progressReporting`, `wholeFile`, `stringInterpolation`, `partials`, and `unsafe`. A plugin contributes one lazily loaded Effect Layer per abstraction. After validation, `module` resolves to an absolute `file://` URL whose real path MUST remain inside the plugin root (§9.7).

### 4.5 Mandatory abstraction guarantees

Every plugin-facing abstraction MUST be:

- **Effect-typed:** methods return `Effect.Effect<A, E, R>` or `Stream<A, E, R>`; synchronous plugin methods are forbidden. The one exception is a pure declaration that performs no IO, such as the provider contribution's optional `declaredCapabilities` (§5.3.1).
- **Schema-defined:** trust-boundary inputs and outputs use `Schema.Schema<A>`.
- **Tagged-error based:** failures are adjacent `Schema.TaggedError` contracts.
- **Capability-declared:** consumers validate typed capabilities before optional methods.
- **Resource-safe:** acquired resources use `Scope`; long operations support `Effect.interrupt`.
- **Idempotent where possible:** apply, register, install, and setup tolerate replay.
- **Deprecable:** members carry `DeprecationNotice` through schema annotation or `deprecated`; removal is release-gated (§18.5, §18.7).

---
