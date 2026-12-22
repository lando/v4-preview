# Lando v4: Plugin Specification

> **Part 10 of 22** · [Index](./README.md)
> **Read next:** [11 Subsystems](./11-subsystems.md)

A plugin is a Bun-loadable package whose manifest declares its public contribution surface. The pluggable abstractions themselves are cataloged in §4.

---

## 9. Plugin Specification

### 9.1 Plugin identity

A plugin has a `package.json` with `name` and `version`, a manifest with `api: 4`, and optionally the `lando-plugin` package keyword for registry discovery. The manifest lives in `package.json#lando`, `plugin.yaml`, `plugin.yml`, `plugin.json`, `plugin.ts`, or `plugin.js`.

`meta:plugin:add` accepts npm registry specs (including scoped names) and the Git locators of §23.3. A `file:` URL MUST name a Git repository; arbitrary directories and direct tarball installs are not supported. Authoring links (§9.10) are separate. Plugins bundled into the compiled binary are loaded without acquisition.

### 9.2 Plugin runtime rules

- Plugin entries SHOULD use ESM; Bun-loadable TypeScript and build outputs are accepted, and CommonJS is supported only through loader interop.
- Plugins run with host permissions; there is no sandbox.
- Plugins receive `LandoPluginContext`, never internal core objects.
- App-scoped commands that load a user Landofile MUST use `UserAppResolver` from `@lando/sdk/services`, rather than raw `LandofileService.discover` (§7.1). They use the SDK planning and provider ports separately when they need them.
- Contributions MAY return Effect Layers, plain values, or factories; the loader normalizes them to Layers.
- Public contributions MUST be declared under `contributes:`. Manifest validation, compatibility checks, and module containment occur before import.
- Module top levels SHOULD remain cheap and side-effect-light. Lazy import limits execution timing but cannot detect arbitrary JavaScript side effects.

### 9.3 Discovery order

CLI discovery precedence, from earliest to latest, is bundled plugins, system plugins under the system plugin root, user plugins under the user data root, app-local plugins under `<appRoot>/.lando/plugins`, then experimental plugins when enabled. Later sources override earlier sources unless dependency constraints reject the result; `disablePlugins:` removes plugins before resolution.

App-local plugins are trusted host code and do not receive a separate execution prompt. Landofile `plugins:`/`pluginDirs:` do not exist yet: neither key is modeled, nothing installs into an app-scoped store, and `.lando.lock.yml` records includes only (§7.7.4).

An explicit source on a top-level native scratch fork selects the source app's local registry under the same policy as invoking a command inside that app (§21.4.1). The caller's app-local registry does not participate, even if the source is refused. This neither grants install trust nor authorizes retargeting a retained runtime.

Library runtimes discover nothing by default and independently opt into bundled, system, user, and app sources (§16.4). Enabling all four produces CLI-equivalent discovery.

### 9.4 Manifest schema

The manifest is an Effect Schema validated before module import. The SDK publishes `PluginManifest` with its optional `contributes: PluginContribution` member; `provides` is not an alias. The table includes the specified contribution surfaces, including those not yet implemented.

| Key | Meaning |
|---|---|
| `name` | Package identity and collision key. |
| `version` | Plugin version. |
| `api` | Plugin API version; the current value is `4`. |
| `description` | Human-readable summary. |
| `enabled` | Default enablement. |
| `updateable` | Whether update management may update the plugin. |
| `channels` | Release channels in which updates may appear. |
| `cspace` | Plugin-owned command namespace. |
| `deprecated` | Plugin-wide `DeprecationNotice` (§18). |
| `config.schema` | Module exporting the plugin config schema. |
| `config.defaults` | Plugin configuration defaults. |
| `contributes` | Manifest-declared public contributions. |
| `contributes.providers` | Runtime providers and optional platform defaults. |
| `contributes.serviceTypes` | Service-type resolvers or declarative service types. |
| `contributes.serviceFeatures` | Single-service plan features. |
| `contributes.appFeatures` | App-wide plan features. |
| `contributes.globalServices` | Global-app service definitions (§20.4). |
| `contributes.commands` | Command descriptors: canonical `id`, nonblank `summary`, and optional `hidden`, `aliases`, `topLevelAlias`, `mcpAllowed`, `templateStepAllowed`, and `deprecated` (§8.1.2, §8.3). |
| `contributes.initSources` | `apps:init` sources: prompts, source auth, dynamic choices, and acquisition locators (§8.8.13). |
| `contributes.templates`, `contributes.recipes` | Template and recipe directories shipped as data: `{ id, path, summary }` (§23.14). |
| `contributes.templateSteps`, `contributes.templateChoices` | Template step kinds and question choice sources (§23.14). |
| `contributes.routerServices` | Router implementations. |
| `contributes.tunnelServices` | Tunnels and app-sharing implementations (`private` and/or `public` visibility, §10.2.2). |
| `contributes.agentProviders` | Coding-agent sandbox providers (§24.3). |
| `contributes.mailCaptureInspectors` | Read-only app-scoped mail-capture inspectors (§24.10). |
| `contributes.remoteSources` | Remote data transports (§10.12). |
| `contributes.datasets` | Syncable data units (§10.12). |
| `contributes.certificateAuthorities` | Certificate-authority implementations. |
| `contributes.loggers` | Logger implementations. |
| `contributes.renderers` | Renderer implementations. |
| `contributes.rendererPanels` | Named default-renderer panel slots (§8.9.5). |
| `contributes.toolingEngines` | Tooling program executors. |
| `contributes.httpClients` | Lando-owned HTTP egress implementations (§10.3.2). |
| `contributes.downloaders` | Verified artifact downloaders (§10.3.3). |
| `contributes.interactionServices` | Prompt and answer transports (§8.10). |
| `contributes.routeFilters` | Provider-neutral route transforms. |
| `contributes.checkKinds` | App check kinds: observation only (§10.5.2). |
| `contributes.checkProfiles` | Named declarative check rule sets and checks (§10.5.2). |
| `contributes.pluginSources` | Plugin distribution adapters. |
| `contributes.secretStores` | Secret resolution stores with owned reference schemes (§9.5.1). |
| `contributes.configTranslators` | Explicit authoring-fragment translators (§7.4.1). |
| `contributes.templateEngines` | Whole-file template engines (§7.3.2). |
| `contributes.doctorChecks` | Isolated diagnostic checks. |
| `contributes.messages` | Lifecycle message factories. |
| `subscribers` | Bounded lifecycle-event subscribers (§11.3.1). |
| `requires` | Core version, service, and capability requirements. |
| `conflicts` | Incompatible plugins. |

Contribution entries use schema-defined identity plus a contained `module` path where code is required. They MAY carry `deprecated`; loading registers notices and use emits `deprecation-used` under §18. Entry-specific fields include provider `defaultFor`; service-type `base`, `extends`, `schema`, `creds`, `artifacts`, `tooling`, and `features`; global-service `enabledByDefault`, `requires`, `conflicts`, `summary`, and `commands`; command `id`, `summary`, `hidden`, `aliases`, `topLevelAlias`, `mcpAllowed`, `templateStepAllowed`, and `deprecated`; panel `id`, `slot`, and `watch`; translator `inputKinds`, `detects`, `refreshable`, and `optionsSchema`; init-source `summary`; remote-source `capabilities`; template `extensions` and `capabilities`; doctor-check `summary` and `tags`; secret-store `schemes`; and subscriber `id`, `selectors`, `priority`, `abortOnError`, and `configKey`.

Command ids MUST be canonical and namespaced. Command descriptors carry no `namespace` field: the `id` prefix is the namespace, and the executable module's `namespace` MUST equal it. Plugins MUST NOT contribute under `plugin:`, `global:`, `scratch:`, or the reserved `meta:plugin:*`, `meta:global:*`, and `apps:scratch:*` namespaces; manifest validation rejects such ids, and plugin aliases MUST NOT claim a registered command topic. Namespaced aliases use `aliases`; bare aliases require `topLevelAlias` and follow §8.1.2 collision rules.

### 9.5 Contribution surfaces

| Surface | Loaded by | Architectural rule |
|---|---|---|
| `providers` | Provider registry | Implements `RuntimeProvider` (§5). The contribution's required filesystem-only callbacks (`appliedPlans`, `appliedStateInventory`, `readAppliedPlanStrict`) are checked when the registry resolves it, not at plugin import (§5.3.1). |
| `serviceTypes` | App planner | Resolves or declaratively defines service types (§6.11). |
| `serviceFeatures` | Service planner | Mutates one service through published context. |
| `appFeatures` | App planner | Mutates selected services through published context. |
| `globalServices` | `GlobalAppService` | Contributes global-app services (§20.4). |
| `commands` | Command registry | Obeys namespace and alias rules (§8.1); a declared `yes` flag follows §8.3.1. |
| `initSources` | Init command | Supplies prompts, source auth, dynamic choices, and acquisition locators; core acquires and commits (§8.8.13). |
| `templates`, `recipes`, `templateSteps`, `templateChoices` | Template run (§23) | Templates and recipes are inert data. Step kinds and choice sources are trusted host code and MUST pass the template-step contract suite (§23.14). |
| `routerServices`, `tunnelServices` | Networking subsystems | Implements routing or sharing contracts (`private`/`public` visibility and identity auth, §10.2.2). Router entries may declare static `requires.globalServices` independently of their implementation id (§10.2). |
| `agentProviders` | Agent sandbox subsystem | Pure `resolveService` Effect producing provider-neutral sandbox `ServiceConfig`, isolated per-app state storage, and truthful capabilities (§24.3). |
| `mailCaptureInspectors` | Observability subsystem | Read-only app-scoped captured-mail inspection over `HttpClient` (§24.10). |
| `remoteSources`, `datasets` | Remote-sync subsystem | Implements the §10.12 contracts; core owns orchestration, `CodeSync`, setup, and tool execution. |
| `certificateAuthorities` | Certs subsystem | Implements certificate authority contracts. |
| `loggers`, `renderers`, `rendererPanels` | Output services | Implements logging, rendering, or frozen panel contracts. |
| `toolingEngines` | Tooling service | Executes compiled tooling graphs. |
| `httpClients`, `downloaders` | Egress services | Preserves the HTTP/download chokepoints. |
| `interactionServices` | Interaction service | Implements prompt transport and redaction guarantees. |
| `routeFilters`, `checkKinds` | Runtime subsystems | Implements the corresponding published contract. |
| `checkProfiles` | Check planning | Declarative data resolved into `CheckPlan` at plan time; never code. |
| `pluginSources` | Plugin install | Resolves a distribution source. |
| `secretStores` | Routed `SecretStore` registry | Resolves the `${secret:...}` references whose scheme it owns, or bare ids when selected as default (§9.5.1). |
| `configTranslators` | Explicit conversion APIs | Produces authoring fragments, never runtime plans. |
| `templateEngines` | Template rendering | Renders whole files under §7.3 purity rules. |
| `doctorChecks` | `DoctorService` | Produces isolated diagnostics and remediation. |
| `messages`, `subscribers` | Lifecycle service | Produces messages or handles bounded events. |

There are no legacy autoload directories; every contribution enters through the manifest.

A discovered plugin's `serviceTypes`, `serviceFeatures`, and `appFeatures` entries MUST be declared under the matching manifest key and exported from the plugin's entry module in a map whose key equals the definition's `id`. Bundled contributions take precedence. Among discovered plugins, a later source replaces an earlier plugin of the same name in place, and the first valid contribution in the resulting order wins. When a requested id has no valid contribution but a plugin declares or exports it incorrectly, the failure MUST name the plugin, the contribution id, and what to repair. A malformed contribution that nothing requests MUST NOT fail planning.

The bundled `@lando/schedule` plugin contributes the `schedule.compile` app feature (§6.2.2) and the `schedule:list` and `schedule:run` commands (§8.2.8). The feature is evaluated for every app that has services and creates companions only for services whose `schedule` is non-empty, so an app with no scheduled job receives no companion service from it. It contributes no build step to any service. It MUST NOT install or require a host scheduler or host daemon.

Trusted command/tooling Effects may consume `ExecutionSessionService` through declared SDK requirements (§22), not core or private engine imports. Manifest and trust rules remain unchanged.

Contribution invariants:

- Config translators MUST declare unique identity and input kinds and run only on explicit request or the declared refresh phase (§7.4.2). They MUST decode snapshots or recipe requests into authoring fragments, never emit plans, perform IO, mutate files, contact providers, or install plugins. Duplicate ids fail without a precedence winner. Optional encoders MUST preserve expressions and secret references under §7.4.1 and §7.8.1.
- Template engines MUST declare identity, extensions, and capabilities. `lando` is reserved. Plugin engines MUST NOT claim Landofile string interpolation; unsafe engines require explicit opt-in and otherwise fail with `TemplateEngineUnsafeRejectedError`. Engines MUST implement the published tag and SHOULD provide the portable helper set.
- Renderer panels MUST declare valid id, slot, watch set, and contained module. Watch names are limited to the closed event taxonomy. Invisible panels remain unloaded; visible panels run isolated, bounded, and are dropped on load or identity failure as `PluginLoadError` (§8.9.5).
- Subscribers MUST use exact event selectors or the published command-terminal family, remain in the plugin priority band, default to non-aborting failure behavior, and MAY request only published config projections. Factories load on first matching event, run once per runtime or contribution generation, and cache their handler. Invalid shape is `PluginManifestError`; escaping modules fail with `PluginModulePathError`.
- Service types MUST declare `name`, `base`, and either a resolver module or the published declarative shape. A service-type implementation MAY explicitly opt into `plannedPort` under §6.11; this is a member of the loaded `ServiceType`, not a new manifest contribution key, and a child does not inherit it. A type that accepts Landofile `extraArgs` marks the launcher it sets as accepting them and supplies reserved-option rules under §6.2 and §6.11; that marking is not a new manifest contribution key. Inheritance is single, bounded, acyclic, and references an earlier type. Landofile tooling overrides type tooling; enabled reserved names produce `landofile.tooling` issues in lint and planning, aggregated by planning in `LandofileValidationError` (§7.8). Type tooling MUST NOT claim top-level aliases. Credentials are exposed only when declared. `ServiceTypeInput` carries the current `appName` and optional `dataName` (the folder's data identity name, §7.4). Resolvers MUST derive generated persisted default values (databases, passwords, buckets) from `dataName ?? appName` and use the current `appName` for runtime identity. They MUST NOT rebuild store names from the current name alone. Refusal advice is a loaded `ServiceType` member, not a manifest key. A resolver that needs a provider capability its `ServiceTypeInput.capabilities` lack MUST fail with `CapabilityError` naming that capability, never a `ServiceTypeError`, so planning can tell a capability refusal from invalid configuration (§6.11).
- Service features receive `ServiceFeatureContext` with that same `appName` / `dataName` contract: generated persisted default values use `dataName ?? appName`, runtime identity uses current `appName`, and owned stores use `serviceStoreName(role)`, whose prefix is already keyed by data identity. Roles remain stable semantic identifiers. Declaration and validation receive `ServiceEndpointContext` with the same name pair and fallback for persisted values, and current `appName` for runtime identity; they have no storage mutators.
- App features MUST declare identity, module, priority, and activation or selectors; an entry with neither is rejected. An active feature that contributes nothing for a particular app, such as `schedule.compile` on an app without schedules, is valid. They MUST use published mutators, MUST declare provider-extension access, and MUST be idempotent across replanning. `AppFeatureContext` does not gain the service-context `dataName` or `serviceStoreName` members from these rules. A feature that needs an additional service MUST request it through `addClonedService` (§6.11.4) and MUST NOT write a service draft directly; the result is a generated companion service (§6.11.5).
- Global services MUST declare identity, module, default enablement, required capabilities, and conflicts. They MUST be pure service-config Effects, MUST NOT consume the active provider or perform network/process IO, and MUST reference a published service type. Listed commands MUST also exist in the same plugin’s `contributes.commands`. Capability, collision, conflict, unknown-type, and command-reference failures remain tagged under §20. Plugins SHOULD pair global services with activating app features.
- Doctor checks MUST use bounded `DoctorCheckContext`, MUST NOT import container-runtime internals, MUST provide remediation or sufficient explanation, MUST redact secrets, and MUST fail in isolation rather than taking down the doctor run. Automatic fixes run only with explicit `--fix` (§10.9).
- Interaction services MUST truthfully declare prompt capabilities, preserve answer precedence and secret redaction, fail unsupported prompts with `InteractionUnavailableError`, never block on stdin in non-interactive mode, and pass the §13.1 interaction contract suite. `stdio` is reserved by core.
- Secret stores MUST declare `id`, `module`, `schemes`, and capabilities; persistence is permitted only in a declared writable backend (§9.5.1). They MUST NOT log or embed values in diagnostics, MUST use the §9.5.1 read/write errors, and MUST pass the §13.1 contract suite. Reference validation MUST precede backend calls.
- Tunnel services MUST truthfully declare capabilities (including `visibilities` and `identityAuth`), accept app-local targets, honor sensitive-target private defaults, owning-identity restriction, and `--allow-public` refusal, pin the forwarded `Host` header to the target route, keep arbitrary host-port forwarding behind an advanced option, route egress through `HttpClient`, provision connectors through `Downloader`, bind foreground processes to `Scope`, persist detached sessions in `StateStore`, use §10.5.1 probing, redact URLs, tokens, codes, and paths, and pass the §13.1 tunnel contract suite (§10.2.2). Core ships no default tunnel service.
- Agent providers (`contributes.agentProviders`) MUST declare unique `id`, `module`, `summary`, and truthful `AgentProviderCapabilities` (`modes`, `supportsLocalModels`, `supportsMcp`, `supportsBrowser`, `supportsAttach`, optional `requiresEgressHosts`; no `defaultFor` matcher). `resolveService` MUST be a pure Effect (no provider, network, or filesystem IO), MUST emit provider-neutral `ServiceConfig` with isolated per-app state storage rather than shared global credential volumes, MUST declare explicit `webEndpoint.auth` (`"provider-native"` or `"lando-session-token"`) when exposing a web UI, MUST NEVER embed raw secrets in plans or environment, and MUST pass the §13.1 `AgentProvider` contract suite (§24.3, §24.12). Core bundles no default `AgentProvider`.
- Mail capture inspectors (`contributes.mailCaptureInspectors`) MUST be read-only over `HttpClient`, enforce app-scoped filtering (refusing cross-app reads from app-pinned callers when app scoping is unavailable), bound and redact returned payloads while preserving app-local verification links, and require no host shell commands (§24.10).

#### 9.5.1 SecretStore contribution

A plugin contributes stores under manifest `contributes.secretStores[]`, each entry `{ id, module, schemes, capabilities }` plus optional `summary` and `deprecated`. `schemes` lists owned `${secret:<scheme>://...}` prefixes and MAY be empty for bare-id stores. The module exports `secretStores`, a map from `id` to a lazy `SecretStore` Layer that MAY require `ProcessRunner`, `PathsService`, and `FileSystem`. Missing exports MUST fail with `PluginManifestError`.

The engine composes every installed store, including the built-in `env` store, into one routed `SecretStore` (§4.3). Schemes are unique across installed plugins; a duplicate is a bootstrap error naming both plugins, never a precedence winner. The router parses each reference with the §7.3.1 grammar, sends scheme references to the owning store, sends bare ids to `defaultSecretStore` (default `env`), and fails unknown schemes or an uninstalled default with `SecretReferenceInvalidError`.

The store contract is `id`, `schemes`, `capabilities`, `get`, `has`, `list`, `describe`, and, for writable stores, `put` and `remove`:

- Reads MUST fail with `SecretNotFoundError`, `SecretStoreUnavailableError { storeId, reason }`, or `SecretReferenceInvalidError { reference }`. Unavailability reasons are `locked`, `unauthenticated`, `denied`, `timeout`, `cli-missing`, `insecure-storage`, `io`, and `session-unavailable`. The read union is `SecretStoreError`; every failure MUST carry remediation. Missing ids use `SecretNotFoundError`, not unavailability.
- `has` is fallible: a store that cannot reach its backend fails with `SecretStoreUnavailableError` rather than answering `false`.
- `list` returns ids only. A CLI-backed store returns only the references it resolved in the current process; it MUST NOT enumerate the backend.
- Secret-store values MUST NOT enter `StateStore`, disk caches, journals, logs, transcripts, telemetry, or errors. Writable stores MAY persist only in their declared backend. In-memory caches MUST expire no later than their owning scope. Private app-data payloads (§10.12.7) and SSH key material (§10.4) are separate storage classes, not permission to persist control-plane tokens there.
- A store declares `capabilities.writable`; `put(id, value, metadata?)` and `remove(id)` exist exactly when true. Writes MUST route by owning scheme. Valid references to read-only or wrong-owner stores MUST fail with `SecretStoreWriteError { storeId, reason }`; reasons are `read-only`, `scheme`, `insecure-storage`, `io`, `lock`, `denied`, and `session-unavailable`. Invalid syntax MUST fail with `SecretReferenceInvalidError`. Removing a missing id MUST be an idempotent no-op.
- An incoming value is registered with the canonical redactor (§3.7) before persistence, before any child process receives it, and before any failure can mention it.
- `describe(id)` MUST return only nonsecret metadata `{ kind?, expiresAt?, issuer?, scopes? }`, or empty metadata for an existing value without it, using the read error union. `list` MUST return ids only. Metadata MUST NOT be treated as permission evidence (§10.12.3).
- `LandoPluginContext.secrets` MUST bind each plugin to one namespace. Its reference is `${secret:lando://<namespace>/<id>}`: namespace is `p-` followed by lowercase hexadecimal UTF-8 bytes of the complete canonical plugin id, and id is a nonempty grammar-safe single key segment (§7.3.1). Encoding MUST be injective, including npm `@` and `/`; literal npm ids MUST NOT be inserted into URI segments. No truncation or lossy normalization is permitted.
- Resolved values, their URI-encoded components, and secret-bearing composites are registered with the canonical redactor (§3.7) before the resolving operation emits any event, result, transcript, or failure; consumers that resolve secrets (`EnvironmentValueResolver` sessions behind start, rebuild, tooling, SQL, scratch, and global flows, and `ShellInteractiveSpec.resolveSecret`) propagate `SecretStoreError` untouched through their tagged result channels.

Bundled stores:

| Store id | Schemes | Contract |
|---|---|---|
| `env` | none | Default store. Resolves bare ids from the active invocation environment (`HostEnvironment`, or the runtime host environment when supplied, falling back to `process.env`); `list` returns the ids present. |
| `lando` | `lando` | Only bundled persistent writable store; file-backed durable user grants under `<userDataRoot>/secrets/`. Backs the plugin credential view and remote setup. |
| `1password` | `op` | Plugin `@lando/secret-store-1password`. `get` validates the reference locally, requires scheme `op`, then runs `op read --no-newline <ref>` through `ProcessRunner` under a bounded, cancellable timeout long enough for a biometric or desktop-app prompt. Successful references are cached in process only, never persisted. Failures are classified from exit status and stderr into the error trio (`not signed in` is `unauthenticated`, lock prompts are `locked`, permission text is `denied`, deadline is `timeout`, missing binary is `cli-missing`, missing item is `SecretNotFoundError`); errors never include stdout or raw stderr. Non-interactive hosts authenticate through `OP_SERVICE_ACCOUNT_TOKEN` or `OP_CONNECT_*`, which pass through untouched and are redacted. |

- Core MUST reserve `op://` for the 1Password store, `lando://` for the durable Lando store, and `lando-session://` for its scope-local ephemeral store. Other claimants MUST fail bootstrap even when the reserved owner is disabled or absent. An absent 1Password owner MUST produce `SecretReferenceInvalidError`, never route to another plugin. The session store is not a replaceable global plugin store and MUST NOT be selected as `defaultSecretStore`.
- A session store MUST expose the same read/metadata/write semantics through the owning operation context, with `${secret:lando-session://<session>/<id>}` references and grammar-safe opaque segments. Resolution MUST require that live scope and matching session identity, not merely possession of the URI. Cross-session use and use after closure MUST fail with `session-unavailable`; closure MUST discard all values and metadata.
- Durable `lando` storage MUST use private directories, owner-only files and temporaries, a store lock, and atomic replacement. Every access MUST verify ownership and reject symlinks or insecure permissions; Windows MUST enforce owner-only ACLs. Read/write errors MUST report `insecure-storage`, not silently repair storage.
- Durable grant rotation MUST hold the per-reference lock across refresh and atomic grant/metadata replacement (§10.12.3). Files MUST be excluded from managed-file backups, journals, exports, and support bundles.
- File-backed values are unencrypted. Doctor MUST state that owner-only storage protects against other local users and accidental disclosure, not the same user, root, or copied backups.

The private database administrator seed at `<userDataRoot>/db-admin/key.v1` (§6.12.4, §12.4) is installation-private engine state for deriving managed catalog admin passwords. It is not a `SecretStore`, not addressable as `${secret:...}`, not part of `LandoPluginContext.secrets`, and MUST NOT be confused with the durable `lando` user-grant store or a future general writable/session secret store.

### 9.6 Plugin install and update

`meta:plugin:add` (`lando plugin:add` or `lando plugin:install`) acquires the package through the §12.8 source store and copies the verified package root into private staging, never installing into the cache. For npm the registry MUST publish a usable `dist.integrity` or `dist.shasum`; a missing or mismatched value fails `verify` before staging, activation, or recording. For Git, resolve and verify the full commit and select the package at the repository root or contained subdirectory. The installed record MUST retain the Git source, requested ref and subdirectory when present, and exact commit, without credentials. The package name and version alone do not identify a Git install.

Both sources require package and manifest validation, module containment, dependency and API compatibility checks before activation (§9.7). Package-manager work uses the private Bun self-execution wrapper (`process.execPath` + `BUN_BE_BUN=1`, §2.1, §3.4, §8.2.4). Installation invalidates plugin and command caches. `meta:plugin:remove` (`lando plugin:remove`) removes the selected user plugin and refreshes the same caches. A standalone host Bun installation MUST NOT be required. A failed `resolve`, `download`, `verify`, `extract`, trusted `postinstall`, or `remove` operation MUST surface as `PluginPackageOperationError` naming that operation, with `exitCode` present only when a package-manager child was observed to exit nonzero; acquisition downloads and extracts are not a `bun install`. A failed operation MUST stop before any later Lando activation, deletion, manifest, registry, cache, or trust mutation; it does not roll back side effects the Bun child already made, and explicit persistent trust grants are retained. Trusted postinstall streams through `Renderer` in human mode and collects in machine mode; `meta:plugin:remove` collects its child quietly in both modes. Neither inherits CLI stdin (§8.2.4).

Install scripts are disabled by default. They MAY run only for explicitly trusted package identities or authoring roots. Persistent grants remain until removed by `meta:plugin:trust:revoke`, and `meta:plugin:trust:list` exposes current grants. Registry, Git, and local trust domains MUST NOT imply one another. Every Git install requires explicit trust for that installation of the resolved commit, even without install scripts, before any acquired code runs or the plugin is activated. It neither uses nor creates an npm grant. Install lifecycle events MUST be observable, cancellable, and redacted. When `meta:plugin:add` needs trust, only `--trust` or an affirmative interactive answer grants it; the command takes no `--yes`, because general confirmation MUST NOT imply consent to run third-party host code. A declined answer, or no way to ask, MUST fail with `PluginTrustRequiredError` carrying the package name as `plugin` and `reason` `declined` or `non-interactive`, before the plugin is activated or trust is recorded.

For batch updates, the no-later-mutation rule applies to the failed plugin, not a rollback of earlier successful candidates. Ordinary package failures may remain per-row results. Process execution, capture-overflow, and timeout failures abort the invocation before any later candidate or core replacement runs (§8.2.4).

`meta:update` (`lando update`) checks registry plugin channels `stable`, `next`, and `dev` through `UpdateService`, honors manifest channel constraints, and updates plugins through the same install path. Git updates MUST use the recorded Git source and selector, never switch to npm or fall back to a registry lookup by package name. A different commit requires fresh per-install trust and validation of the same plugin identity, even if the version is unchanged. `--trust-git=<plugin-name>@<full-commit>` approves only that pair for this invocation and may be repeated. Without that approval or on failure, report the reason and keep the installed copy and pin. Binary self-update remains the separate §17.6 protocol.

Npm acquisition and updates MUST resolve the registry from an explicit caller override, then the package scope's `@scope:registry`, then `registry`, then the public npm registry; publication additionally honors `package.json#publishConfig.registry` after the explicit override. The user config is `NPM_CONFIG_USERCONFIG` (case-insensitive) or `~/.npmrc`; non-empty `npm_config_*` environment values override file keys. Lando's readers honor the runtime's configuration-source policy (§16.5): `user: false` skips the npm user config file and `env: false` ignores `npm_config_*` overrides and ambient `${VAR}` expansion. They do not read project `.npmrc` or npm certificate settings. Config MUST be snapshotted lazily per acquisition, update, or publish invocation, never process-cached.

All registry consumers MUST choose the most specific nerf key first, then `_authToken` (Bearer), `_auth` (base64 `username:password`), or `username` plus base64 `_password` at that same key. Fields MUST NOT be paired across scopes. Unexpanded placeholders and credentials containing NUL or line breaks are not usable credentials. Host HTTP requests carry the resolved Authorization header only to the selected registry's host and port, using npm path-walk matching and then the registry-path fallback; cross-host tarballs receive no credentials, even when configured for that host, and cross-origin redirects strip Authorization. Metadata and tarball HTTP 401 or 403 failures are `RecipeSourceError` kind `auth`. Remediation names the config path and includes a copy-pasteable `//host/path/:_authToken=${NPM_TOKEN}` assignment when auth is absent. Credential readers MUST register raw, decoded, encoded, and full-header values with `RedactionService` before observation. Registered values remain authoritative over all pattern exemptions. Pattern redaction exempts an assignment or signed-query value only when it is exactly one complete environment-variable reference (`${IDENT}`, `${IDENT?}`, `$${IDENT}`, `$${IDENT?}`, or `$IDENT`, where `IDENT` is `[A-Za-z_][A-Za-z0-9_]*`), written bare, inside double quotes, or inside double quotes with an equal backslash run on both sides, and only at a verified terminator: the character after the whole value is end of input or a stop character of that grammar's stop class. The same rule holds in the normal, bounded, and exported pattern paths and in the transcript profile's assignment grammars. A suffixed, single-quoted, escaped-dollar, malformed, unequal-backslash, or truncated value remains masked, and a `$${...}` form that is not a complete reference is masked whole, including its closing brace. An unregistered literal credential spelled exactly `$` plus identifier characters is therefore not masked by this layer, the same as `${IDENT}`; registered values are still masked by the value layer that runs first. Object secret-field masking is unchanged.

Publication MUST preserve the discriminated credential rather than treating Basic as Bearer. Bearer uses child `BUN_CONFIG_TOKEN` with explicit `--registry`, never ignored `BUN_AUTH_TOKEN`. Basic uses child `LANDO_NPM_BASIC_USERNAME` and `LANDO_NPM_BASIC_PASSWORD`. Both modes use an owner-only, secret-free temporary Bun config outside package and `dist`. The config's `[install] registry` object selects the target and references the appropriate credential environment variables; scoped packages also get an explicit `[install.scopes]` entry so inherited scope mappings cannot override the selected target. Bun receives `--config=<absolute-path>` in equals form, not a separate path argument, and Basic receives neither `--registry` nor `BUN_CONFIG_REGISTRY`. Conflicting inherited registry/token environment spellings MUST be removed. Password punctuation is passed literally through the environment, never through URL userinfo. The temporary config MUST be Scope-finalized on success, failure, and cancellation. No credentials are persisted in project config, argv, caches, events, or output.

The shared Bun child runner MUST project the resolved Lando network plan for installation/postinstall, publish, declaration compilation, removal, and `lando bun` / `lando x`. It removes conflicting proxy spellings, including `ALL_PROXY` and lowercase `no_proxy`, before setting canonical `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`; explicit null and no-proxy decisions survive. Certificate material is validated as complete X.509 PEM blocks, deduplicated, and published as an immutable content-digest-named, certificate-only bundle under the paths-owned user-cache location. Identical bundles are not rewritten. Default host trust uses additive `NODE_EXTRA_CA_CERTS`, merging any inherited extra-CA material. Strict trust excludes parent extra CAs and uses verified replacement `--cafile` on supported package verbs; empty strict trust fails before spawn. Since bunx ignores CA flags and `--config` install.cafile, strict bunx is confined with `--no-install`; an installed local binary runs without registry requests, and absent binaries fail without downloading. Conflicting install overrides and commands without a verified strict registry projection fail with tagged remediation. Arbitrary child programs are not a network sandbox guarantee. Lando MUST NOT change `HOME` or fabricate a child `NPM_CONFIG_USERCONFIG` override. Full Bun config-source isolation is deferred; this does not weaken Lando's own reader policy.

### 9.7 Plugin loading rules

- Manifest validation, source resolution, compatibility, module resolution, and realpath containment precede import.
- Bundled modules are statically included; external modules use absolute file URLs. Cwd-relative imports and paths escaping the plugin root are forbidden.
- External entries and contribution modules MUST use the host-owned SDK and Effect instances in §7.1.1, including when a contribution loads before its entry. Plugin-local peer copies MUST NOT override them; other bare packages resolve beside the importing file. Host ownership does not waive manifest compatibility checks.
- Each selected non-bundled package with a path has a private machine-local implementation identity: its canonical realpath and a deterministic stat-only walk. Every regular file outside `node_modules` and dot-directories contributes its relative path, size, `mtimeNs`, `ctimeNs`, and inode. Dependency installation identity uses that tuple for one-level `node_modules/<pkg>/package.json` and `node_modules/@scope/<pkg>/package.json`. Walks use `lstat`; a symlink contributes its literal target and the target stat, but is never traversed. Bundled identity is name plus version; embedding-supplied modules without paths are excluded. These coordinates MUST NOT enter SDK manifests, `AppPlan`, or public schemas.
- An implementation change MUST take effect on the next command or app-generation acquisition. The Bun adapter records identity only after successful import and serializes drain, eviction, and import process-wide, without interruption between eviction and import. Before eviction it supersedes every open generation using that package's previous identity, prevents new admissions, waits for all leases to finish, and closes those scopes (§10.14). It evicts disk-module cache keys contained by canonical path segments in the package root, including transitive modules; package-private `node_modules` keys are evicted only when dependency identity changes. Host-owned virtual SDK and Effect modules MUST NOT be evicted. Entryless packages follow the same rule for lazy contributions. Failed imports clear partial and rejected package-module cache entries so the next corrected import evaluates again.
- One manifest-resolution pass per runtime, or per contribution generation in a retained MCP host (§10.14), selects plugins for discovery, the contribution graph, help, routing, MCP, and configuration validation, with ordinary discovery precedence, roots, app-local plugins, and disables. A command that installs plugins MAY run a resolution pass after each install to verify that the new copy is selected and loads (§23.10); those passes do not change the running selection. A later source replaces an earlier plugin with the same name. Across different plugins, the first command owner in precedence order keeps a command id and the shadowed declaration is reported as a diagnostic; a winner that later fails to load is never replaced by the shadowed command. A manifest that repeats a command id is invalid.
- Plugin command identity, listing, routing, and MCP eligibility come from manifest command descriptors; CLI metadata listing and routing MUST NOT import plugin entry or command modules. MCP schema construction loads the implementations it exposes. There is no persisted plugin-command cache; bundled descriptors are also embedded at build time for level-`none` help (§12.1). Executable loaders stay lazy and keyed by canonical id; a declared command without a loader stays listed; declaration alone does not establish implementation availability, so the missing loader is reported when the command is used, its target help is requested, or MCP validates it.
- Native top-level dispatch resolves a token that no built-in or tooling task owns (a plugin command id or one of its active aliases) through the graph, loads and validates its `ExecutableCommandSpec` (§8.3), and runs it under the declared `bootstrap` level, routing its output through a live `StreamFrameSink` under §8.11.3 when the spec declares `streamingMode: "live"`. Event command steps MAY invoke the same lazy implementation and honor the same declaration. A command module that fails to load or validate fails only that command.
- Each contribution module loads on first use. Config translators load only for explicit translation or the declared local-snapshot refresh phase (§7.4.2), never ordinary discovery/loading.
- Layer results compose into the runtime; plain objects are wrapped as Layers.
- A throwing module becomes `PluginLoadError`, marks that plugin unhealthy, and MUST NOT prevent unrelated plugins from loading. A command module that throws or fails validation fails only that command; the plugin's other commands stay available.
- Experimental-source runtime loading is not implemented; when added, it MUST join the same contribution graph at final discovery precedence.

### 9.8 The `LandoPluginContext`

| Member | Access granted |
|---|---|
| `id`, `version`, `config` | Plugin identity and decoded configuration. |
| `cwd`, `userConfRoot`, `userCacheRoot`, `userDataRoot`, `platform` | Validated host context and roots. |
| `logger` | Host logger. |
| `stateStore` | Durable store pre-rooted to `plugins/<id>` (§12.7). |
| `httpClient` | The host-owned standard Effect `HttpClient` with Lando trust wiring (§10.3.2); per-request `RequestPolicy` is fiber-scoped and supplied by the calling fiber, not pre-wired. Plugin authors bound or opt out of a request's stall deadlines with the fiber-scoped `HttpRequestTimeout` reference from `@lando/sdk/services`, provided around the request (§10.3.2). |
| `managedFiles` | Managed-file view pre-namespaced to `owner:<id>` (§10.13). |
| `secrets` | Durable `lando` credential view bound to the encoded plugin namespace: `get`, `has`, `list`, `describe`, `put`, `remove`, and `reference(key)` returning `${secret:lando://<namespace>/<id>}` (§9.5.1). Session credentials use the operation context, not this persistent view. |
| `events.publishRender` | Publish-only access to the closed `RenderEvent` union (§8.9). |

`stateStore` MUST prevent access to core or other-plugin state, and plugins MUST NOT hand-roll atomic writes or lockfiles outside it. `secrets` MUST prevent cross-plugin access, never returns a raw value into an event, result, or receipt, and is the only place a plugin may persist a credential. `managedFiles` MUST prevent cross-owner remove, adopt, or release operations. `events.publishRender` schema-validates and redacts events and does not expose arbitrary publish, subscribe, wait, or query access. Plugins never receive the runtime Layer; they receive only declared services.

`PluginStateStore.withLock(key, body, options?)` MUST acquire an exclusive lock in the plugin's own namespace. `PluginStateLockOptions` accepts an optional wait class `wait` (`brief` or `operation`), an optional integer `timeoutMs` from `0` through `600000` that overrides the wait class, and an optional `resource` label (at most 512 characters) that wait notices and timeout errors name; invalid options MUST fail before opening the lock. Without either, the lock uses the `brief` budget; `operation` uses `LANDO_LOCK_TIMEOUT_MS` (§12.7.1). Plugins do not select a lock mode through this API.

### 9.10 Plugin authoring toolkit

Core provides `meta:plugin:test`, `meta:plugin:build`, `meta:plugin:link`, `meta:plugin:unlink`, and `meta:plugin:publish`. These are not contribution surfaces and have no default top-level aliases. The bundled `plugin` template (`lando create plugin`, §23) scaffolds standalone plugin packages and replaces `meta:plugin:new`. Its variants cover service types, providers, tooling engines, template engines, route filters, config translators, recipes, and bare plugins, and MUST emit a buildable, testable, linkable plugin package. Their manifests MUST pin the exact Effect version Lando was built with, not `catalog:`. Plugin loading uses the host-owned Effect instance (§9.7). The standalone package TypeScript project MUST cover both source and tests using Bun types.

Scaffolding a new plugin MUST leave its project ready for editor typechecking, test execution, declaration and JavaScript builds, and dry-run publication with only the Lando executable, including when the registry is unreachable. If authoring dependency preparation fails, the scaffold MUST not publish authored files or prevent a retry in the same empty destination. The version-matched authoring kit (§17.3) supplies actual SDK and Effect modules, their types, Bun declarations, and the matching host TypeScript compiler. The generated package declares the SDK as a relative file development dependency with a pinned content identity; its archive travels with the authored project. The portable authoring dependency closure, including Effect, has exact development pins so a package-manager install does not pick different transitive versions. The TypeScript 6 compiler alias is pinned only under the optional TypeScript 6 API dependency, so it cannot take the TypeScript 7 command's place in the project's executable path. TypeScript selects its native package for the host. These authoring dependencies do not become mandatory runtime dependencies of the built plugin, and other authored runtime dependencies remain intact.

The scaffold, test, and build paths share one project-local preparation operation. It validates the managed project's declared pins, existing SDK archive content, and installed kit versions before mutation or child execution, restores missing kit packages from the matching Lando build, and never replaces an existing package directory or authored file. Publication validates the managed project's pin before reusing a current build, including with `--no-test`; it may skip kit materialization when neither build nor test is needed. Pin or installed-version disagreement MUST fail with tagged remediation identifying the expected and running kit rather than silently substitute packages. Preparation is serialized per project, publishes complete packages from contained staging, MUST NOT traverse external linked parents or run installation scripts, and MUST NOT contact a registry. Warm preparation with all packages present validates metadata and the SDK archive without extracting files to disk or writing. The standalone typecheck and declaration build invoke the exact local compiler through embedded Bun, without a registry resolution fallback for the managed project.

Authoring commands MUST route Bun work through the embedded Bun contract, MUST keep changes within the plugin store or selected source tree, MUST NOT mutate global config or app lifecycle, and MUST keep generated plugin top-level imports within cold-start policy. Link trust applies only to explicitly permitted authoring roots and MUST NOT trust registry extraction paths. Publishing MUST rebuild stale artifacts, test unless explicitly skipped, revalidate manifest and contained module paths, keep tokens out of argv, and support a non-publishing dry run.

---
