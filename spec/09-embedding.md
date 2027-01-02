# Lando v4: Embedding and Library Use

> **Part 9 of 22** · [Index](./README.md)
> **Read next:** [10 Plugins](./10-plugins.md)

An embedding host is a Bun program that uses the same Effect runtime, planner, providers, plugins, and lifecycle bus as the CLI (§3.6), with resource lifetime owned by `Scope`.

---

## 16. Embedding and Library Use

### 16.1 Concept and use cases

Embedding is first-class for:

| Use case | Supported purpose |
|---|---|
| Test frameworks | Provision, inspect, execute in, and scope-teardown apps. |
| CI and automation | Plan, validate, and apply Landofiles without invoking the binary. |
| IDE/editor extensions | Subscribe to events, query state, and drive lifecycle operations. |
| Web UIs and dashboards | Expose typed Lando operations through a host transport. |
| Custom CLIs and wrappers | Pair core with curated plugins and host-owned UX. |
| Monorepo orchestrators | Drive multiple apps within one fiber tree. |
| Config translation tools | Explicitly invoke contributed translators and emit canonical authoring fragments. |
| Programmable local tooling | Compose typed operations in borrowed or owned environments, retain interactive processes, and collect private artifacts without an external automation service (§22). |

Hosts MUST use core’s provider registry rather than wrapping Docker or Podman directly. They MAY replace abstractions declared pluggable in §4, but non-pluggable service contracts remain private. Parsing CLI output is not an embedding API.

### 16.2 Public API surface

The public API is Effect-native only. There is no Promise facade, synchronous wrapper, or parallel Effect-hiding API; hosts run Effects only at their outer boundary and retain typed successes, failures, streams, causes, and scopes.

| Entry point | Stable surface |
|---|---|
| `@lando/core` | `makeLandoRuntime`, `openLandoRuntime`, `resolveApp`, `LandoRuntimeOptions`, `LandoRuntimeServices`, `LandoRuntime`, `BootstrapLevel`, `App`, `AppSelector`, `AppResolveError`, `WorktreesApi`, `WorktreeOperationError`, `AppWorktreeError`, `CreateWorktreeOptions`, `DestroyWorktreeOptions`, `AppWorktreeInfo`, `AppWorktreeListResult`, `AppWorktreeDestroyResult`. |
| `@lando/core/services` | Public service tags from §3.4, including registries, planning, lifecycle, IO, rendering, interaction, redaction, telemetry, diagnostics, tunnel, and MCP services plus §4.2 pluggable tags. |
| `@lando/core/paths` | `resolveLandoRoots`, `makeLandoPaths`, `normalizeHostPlatform`, `LandoRoots`, `LandoPaths`, and `RootOverrides` (§7.5.1). |
| `@lando/core/schema` | Published schemas from §7.8. |
| `@lando/sdk/schema/standard` | Standard Schema V1 and Standard JSON Schema V1 views; both supported JSON Schema input drafts share the authoring projection (§7.8). |
| `@lando/sdk/app-features` | `appFeatureServiceView`, `freezeAppFeatureValue`, `triggeredAppFeatureServices`, `selectAppFeatureServices`, `writableAppFeatureServices`, `appFeatureUndeclaredMutationError`, `appFeatureMutatorRefusal`, and `makeAppFeatureMutationLedger`: the one read-only view projection, activation, selector, declared-write resolution and refusal, and mutation-conflict implementation shared by planning and `runAppFeatureContract` (§6.11.4). |
| `@lando/core/landofile` | `emitLandofileYaml`, `emitLandofileYamlEither`, `parseLandofile`, `readLandofileLayout`, `legacyLandofileLayout`, and `LandofileEmitError` (§7.8.1). |
| `@lando/core/secrets` | Everything `@lando/sdk/secrets` exports, including `createRedactor` (whose `Redactor` carries `redactString`, `redactValue`, and `redactPrefix`, which returns the masked text and the construct it leaves open as a `RedactedPrefix`), `createSecretRedactor`, `createPayloadRedactor`, `redactValueWith`, `redactSecretField`, `redactProseField` (one comment line), `findOpenSecretConstruct`, `maskOpenSecretConstruct`, `RedactionProfile`, the canonical pattern catalog, `REDACTED`, the secret-name recognizers (`isSecretFieldName`, `isSecretEnvName`, `isSecretStructuralName`), and the published default credentials (`DEFAULT_PASSWORD`, `MINIO_DEFAULT_PASSWORD`, `MSSQL_DEFAULT_PASSWORD`, `PUBLIC_DEFAULT_CREDENTIALS`, `isPublicDefaultCredential`) (§3.7). |
| `@lando/core/errors` | Published tagged errors. |
| `@lando/core/events` | `EventService`, event schemas, priority bands, and standard sequences. |
| `@lando/core/cli` | Programmatic built-in command operations (§16.7). |
| `@lando/core/execution` | `openExecutionSession` and opaque session/environment/process contracts (§22); thin Effect-native facade over `ExecutionSessionService`, not another runtime. |
| `@lando/core/testing` | Supported deterministic test fixtures (§16.8). |
| `@lando/core/docs/components` | Executable-guide JSX/Astro runtime and AST helpers (§19.3); unstable, outside the semver-stable set. |
| `@lando/core/docs/redactions` | Canonical transcript redactions (§19.6); unstable, outside the semver-stable set. |

The removed `@lando/core/oclif` adapter is not public. Anything not listed above is internal and MAY change between patch versions. Public schema types are inferred from schemas; parallel hand-written public types MUST NOT be introduced. App-handle and worktree operation results (`StartAppResult`, `StopAppResult`, `RestartAppResult`, `RebuildAppResult`, `DestroyAppResult`, `InfoAppResult`, `PreviewAppResult`, `ExecAppResult`, `ToolingResult`, `StorageListResult`, `StoragePruneResult`, `StorageResetAppResult`, `TunnelSession`, `ShareStopAppResult`, `SyncResult`, `AppRemoteEntry`, `AppRemoteMutationResult`, `RemoteTestResult`, `RemoteEnvironment`, `ConfigLintResult`, `AppWorktreeInfo`, `AppWorktreeListResult`, and `AppWorktreeDestroyResult`) are Effect Schemas exported from `@lando/sdk/schema` and registered in `publicSchemaRegistry`; `@lando/sdk/app` re-exports their inferred types along with `WorktreesApi`, `WorktreeOperationError`, `CreateWorktreeOptions`, and `DestroyWorktreeOptions`, and the matching CLI commands use the same schemas as their `resultSchema`. The renderer, event, subscriber, and plugin-context contracts named in §8.9 and §9 are compatibility-governed SDK surfaces once released; before release they may change shape with no compatibility decoder, persisted-state migration, or deprecation cycle. The remote-sync design keeps data movement in `RemoteSource`/`Dataset` and application-code movement in `CodeSync` (§10.12).

Embedders consume the same structured diagnostic coordinates: route conflict paths and files (§6.6), ownership and recipe compile path segments (§8.11.1, §8.8), and the raw selector string on a Landofile write failure (§8.11.1). The unreleased replacements are listed in §18.1.

### 16.3 The `LandoRuntime` factory

`makeLandoRuntime(options)` returns one scoped Layer satisfying the requested runtime services. Its options name `bootstrap`, `cwd`, `plugins`, `config`, `configSources`, `overrides`, `logger`, `renderer`, `interaction`, `projectHostApproval`, `telemetry`, `cacheRoot`, `installSignalHandlers`, and optional `scratch` acquisition (§21).

Required behavior:

- Options MUST be schema-validated, and bootstrap failures MUST remain tagged by stage. A global-config `ConfigError` (§7.5) raised while the `ConfigService` layer builds keeps its own tag and is never wrapped in `LandoRuntimeBootstrapError`.
- Each call MUST create an independent cache, plugin registry, and event bus.
- Construction MUST NOT mutate environment variables, current working directory, or signal handlers unless `installSignalHandlers` is true.
- Bootstrap MUST follow §3.2 through the selected level and emit the same lifecycle events as the CLI. Both runtime factories guarantee only the services shared by every possible selection when the tier is dynamic.
- The outer `Scope` owns all runtime resources and teardown.
- Host overrides MAY replace only §4 pluggable abstractions and take precedence over defaults.
- An embedder MAY provide `projectHostApproval` to review host access (§7.9). The callback receives the canonical project root and the covered items. Their `detail` is what the prompt shows: control characters are written out, and only the secret values of the user's environment are masked. It can hold a secret that the project itself contains, so the embedder masks it before logging it. It may return a boolean or a promise of a boolean. Only `true` grants approval for the reviewed content. `App.previewChanges` never calls it, and fails with everything the operation would pass to it (§6.15).
- Scratch bootstrap MUST construct scratch services against the already acquired host overrides. A routed scratch MUST use the same selected `RouterService` instance for global-consumer admission, publication, and withdrawal on destroy or failed acquisition. The runtime MUST NOT reacquire the host router layer for the scratch tier.
- Library defaults are `bootstrap: app`, `silent` logging, `json` rendering, non-interactive prompts, host-provided plugins only, telemetry enabled unless disabled, and no signal handlers. App bootstrap requires an authoritative cwd. Unanswered non-interactive prompts fail fast (§8.10.3).

`openLandoRuntime(options)` acquires one runtime in the caller’s scope and returns retained methods `app`, `scratch`, `worktrees`, and `run`. It MUST NOT reacquire the runtime per call. Scratch acquisition, whether configured through the `scratch` option or requested through `runtime.scratch`, MUST use the runtime's captured cwd, never a later ambient `process.cwd()`, for default fork Landofile discovery and for cwd-derived scratch mounts. `runtime.worktrees` exposes apps-level worktree orchestration (`create`, `list`, `destroy`, §24.8), because creating a worktree provisions a distinct app handle rather than mutating an existing `App`.

Construction and requirement types MUST reflect the requested tier (§22.2). Omitting `bootstrap` selects the scratch tier for `openLandoRuntime`. App handles and `runtime.worktrees` require the app or scratch tier. A scratch opening input and `runtime.scratch` require the scratch tier. Incompatible requests fail before discovery, planning, or acquisition. `run` discharges the services supplied by the retained tier, including `ScratchAppService` at the scratch tier. Hosts invoke `openExecutionSession` through `runtime.run`, whose Effect-provision meaning is unchanged.

The host modules in §7.1.1 are process-owned: lazy `Bun.plugin` registration outlives runtime scopes. Multiple runtimes using the same loaded Lando library share SDK and Effect module identities, not caches, plugin registries, event buses, or scopes. Per-runtime selection of independent SDK or Effect versions is unsupported. Runtime teardown MUST NOT clear the process-wide plugin registry.

`resolveApp(selector)` is the Layer-native equivalent of `runtime.app(selector)`. Selector precedence is `id` > `landofile` > `root` > `cwd`; lower-precedence fields MAY accompany a selector only when they validate against it. Unknown ids and mismatches fail with `AppResolveError`. A decoded Landofile MUST include an authoritative root. Resolution MUST use retained roots and cwd, never a later ambient `process.cwd()`. With no selector, resolution uses the runtime cwd or its configured scratch app.

The returned opaque, SDK-published `App` handle captures app identity and runtime services. Hosts consume handles and MUST NOT implement them structurally.

| `App` member | Contract |
|---|---|
| `id`, `ref`, `root`, `plan` | Stable app identity, root, and planned state. `plan` is what the handle captured when it was resolved: a desired `AppPlan` with its event steps when a Landofile was loaded, otherwise the provider's `AppliedAppPlan` record, which has no `events`. |
| `start`, `stop`, `restart`, `rebuild`, `destroy` | Typed lifecycle operations. `stop` takes `StopAppOptions.services`: omitted or an empty list (`services: []`) stops the whole app, as for `start`, `restart`, and `rebuild`; a nonempty list is a selected stop (§6.15), whose result carries `servicesKeptRunning`; an unknown or empty name fails with `ServiceNotFoundError` before mutation. `start` takes `StartAppOptions.park`: with a non-empty `services` it parks exactly those services and starts their prerequisites normally (§6.2.6); `park: true` with omitted or empty `services` is never read as a whole-app start and fails with `ServiceParkError` reason `selection-required`. `StartAppError` includes `ServiceParkError`, whose every reason (`selection-required`, `completion-intent`, `companion`, `database`, `parked-dependency`, `parked-build-step`; §6.2.6) is a refusal before the start changes anything, and a parked start on a provider without `parkedServices` fails with `CapabilityError`. `RestartAppOptions`, `RebuildAppOptions`, and `ResetStorageOptions` have no `park` member. Each `StartAppResult.servicesStarted` row of a parked service carries `parked: true`, as does its `ServiceInfo` in `InfoAppResult`; `ToolingResult.parked` lists the services a tooling call started parked and is a subset of its `started` (§8.6). All three fields are omitted when nothing is parked. |
| `previewChanges` | Takes `PreviewAppOptions`: `operation` (`start`, `restart`, or `rebuild`) with the `services`, `park`, and `reconcile` options of that operation. Returns `Effect<PreviewAppResult, PreviewAppError>`, the dry run of §6.15. It acquires no managed start scope. |
| `storage.list` | Root-bound user-app operation. Takes no options and returns `Effect<StorageListResult, StorageListError>`. Lists planned stores and observes unused volumes without taking the app mutation lock or preparing the runtime (§6.15). |
| `storage.prune` | Root-bound user-app operation. `PruneStorageOptions` accepts an optional abort signal and `approved?: readonly string[]`: opaque `approval` tokens from `storage.list`. Only matching candidates may be pruned; an empty array approves none. When `approved` is omitted, prune freezes the current candidates under the root lock without prompting. Returns `Effect<StoragePruneResult, StoragePruneError>` with removed and skipped volumes (§6.15). |
| `storage.reset` | Root-bound user-app operation. Takes `ResetStorageOptions`, a `StorageResetRequest` with a nonempty `services` tuple and optional abort signal. Returns a typed `Effect<StorageResetAppResult, StorageResetAppError>` with required `storage` on success. Its error channel includes start and resolution errors and `ServiceStorageResetError` for reset refusals (§6.5.2, §6.15). It uses the managed selected-start lifetime (§16.6). |
| `info` | Typed app and service information. |
| `exec`, `tooling`, `logs` | Scoped execution and streaming operations. |
| `share`, `shareList`, `shareStop` | Scoped or detached tunnel operations (§10.2.2). |
| `pull`, `push`, `switch`, `remote` | Remote-sync contract over source/Dataset plugins (including bundled `dotenv`) and core `CodeSync`. Code changes invalidate old plans/handles even with `noPull`; all selected bindings MUST be re-resolved (§10.12). |
| `config`, `events` | App-scoped configuration and lifecycle access. |

`start`, `restart`, `rebuild`, `tooling`, `pull`, `push`, and the hook resolution of `stop` and `destroy` execute authored intent, so they never run from an applied record alone. A desired handle uses its captured plan and Landofile unless it refreshes its remote snapshot as described below. An applied-only handle reads the current Landofile for the operations that need authored intent, and what each operation reads is fixed:

| Operation | Applied-only handle |
|---|---|
| `start`, `restart`, `rebuild` | Replan the Landofile at the recorded root before any mutation. A missing or invalid file fails with the loader's or planner's tagged error; one that names another app, or a recorded root that now resolves elsewhere, fails with `AppResolveError`; one that only selects another provider reaches placement and fails with `AppPlacementError`, whose remediation names the recorded provider. |
| `tooling` | Replan the Landofile at the recorded root as an `existing`-purpose plan and compile the tasks from that same snapshot. Another app or root fails with `AppResolveError`; a provider-only change does not fail it, because host-only tasks need no provider and container steps keep the owning-engine check. |
| `pull`, `push` | Replan at the recorded root for `existing` containers. Select the remote and `sync` bindings from the same Landofile (§10.12). Another app or root fails with `AppResolveError` before transfer. |
| `stop`, `destroy` hook resolution | Read the Landofile at the recorded root. A missing, unloadable, or mismatched file reports `landofileEvents: { status: "skipped", reason }` and never fails the teardown for that reason. |
| `exec` | Run against the recorded plan, and load the Landofile at the root for its authored context, so a missing or unreadable file fails `exec` without changing the plan. |
| `info` | Report the recorded plan; deep `info` loads and replans the current Landofile for the desired view; a missing or unloadable Landofile fails with the loader's error, and only a planning failure falls back to the applied rows. |
| `logs` | Refresh the recorded applied state and add leftovers (§5.3.1); `logs` does not replan the Landofile. |

Without a handle, `exec`, `tooling`, and `logs` plan the current Landofile for `existing` containers, so a capability the provider withholds only for creation does not fail them; a start one of them triggers replans `live` for `create`.

Inputs are option objects. One-shot methods require no runtime services after binding; live resources and subscriptions retain `Scope.Scope`. Typed Effects are returned directly, not renderer envelopes. Exec and tooling output capture follows §8.11.3, including omission of captured-output fields when a host supplies a sink. `app.start()` is managed by default; detached behavior requires explicit opt-in.

After its own `remote.add` or `remote.remove` writes, the handle MUST refresh the Landofile and `existing` plan together once at its pinned root, checking app identity. Remote reads, pull and push use that handle-local snapshot at execution time, including effects constructed before the edit. Removing the last remote MUST NOT reactivate an installed source as a fallback on this handle. If refresh fails, refuse further remote use with a tagged error directing the caller to reopen the app. External edits alone do not refresh a captured snapshot. `app.plan`, non-remote methods and other handles retain their prior behavior.

Remote methods MUST enforce §10.12.8 and retain applied-data/code side effects on failure. General approval MUST NOT assert protected typed confirmation. Non-interactive hosts MUST fail protected operations requiring that confirmation. Tether MUST NOT be exposed as a library method or through programmatic CLI dispatch, even with a custom interactive renderer. Session credentials and named overrides MUST remain with their owning scope; config pull MUST use the private file landing rules, not promise an overlay for a later start (§10.12.7).

**Runtime reuse is the required performance shape for long-lived hosts.** Hosts SHOULD acquire one runtime at the lowest sufficient bootstrap level, reuse it across sequential programs, and close it only at host shutdown. Reuse avoids repeated bootstrap, plugin contribution-graph construction, and cache loading; Landofile app-root discovery stays operation-owned (§7.1) and is the basis of the §2.1 hot-path budgets. Isolation-sensitive tenants or tests use separate roots and runtimes. Hosts driving many scratch apps SHOULD reuse one non-scratch runtime and call `runtime.scratch` (§21.12).

Effect programs MAY use `UserAppResolver` from `commands` bootstrap for canonical user Landofile loading (§7.1). It does not select a provider, create an `App` handle, or grant process stdio (§8.3).

Effect programs at `app` bootstrap MAY use `DatabaseCredentialConvergence` to preview or apply catalog credential deltas for an exact canonical user root and optional service (§6.12.4, §10.7). The port revalidates desired and applied placement itself; callers MUST NOT assert a physical target. Hosts that need interactive fallback supply `readPassword` through `InteractionService` or a granted stdin effect; the port never opens process stdio on its own. Lifecycle convergence on `app.start` / restart / rebuild remains internal to the activation applier and does not require hosts to call this port.

### 16.4 Plugin behavior in library mode

Library runtimes discover no plugins by default. Hosts explicitly contribute direct Layers, pre-resolved manifests and entries, or independently enable bundled, system, user, and app discovery.

- All sources form one contribution graph under §4.3 precedence and §9 conflict rules.
- Direct Layers and manifests MAY be mixed; manifest contributions outrank raw Layers only through declared selection metadata.
- Bundled discovery uses statically included modules. System, user, and app discovery use validated external imports and require external imports to be enabled.
- App discovery selects an app-local plugin only with the approval of §9.3. An embedder answers through `projectHostApproval` (§16.2), separately from the TypeScript layers; without it, or with any answer but `true`, construction fails with `HostApprovalRequiredError` and the plugin is not imported.
- `disable` applies last and removes a plugin regardless of source.
- Requesting a provider without contributing or discovering one MUST fail with `NoProviderInstalledError`.
- CLI mode enables bundled, system, user, and app discovery; library mode defaults each to false.

### 16.5 Configuration in library mode

An embedder that calls `runCli` without an entry snapshot gets a fresh acquisition of the §7.5 source stack on every call, including when it reuses the same context. Pre-runtime CLI consumers (including shellenv, install, and uninstall) derive their roots from that invocation's snapshot.

Configuration precedence is the §7.5 stack: built-in defaults, optional user configuration (`config.yml`, `config.d/*.yml`), optional environment overrides, host `config`, then the Landofile at app bootstrap. Host `config` accepts any `GlobalConfig` field. The merged stack is decoded once per `makeLandoRuntime` build; an invalid value in any layer, including the host layer, fails the layer with `ConfigError` whose issues carry `source: { layer: "host", path }` for host-authored values. The resulting snapshot is fixed for the runtime's lifetime, `ConfigService.load`/`get` are infallible, and a host MUST build a new runtime to observe changed files or environment.

Hosts MAY skip user configuration and environment input for hermetic operation through `configSources: { user?: boolean, env?: boolean }`; `user: false` reads no config files and `env: false` reads no configuration overrides, root variables, `LANDO_PROVIDER` selection, or proxy/CA variables, while platform identity (`HOME`, XDG, `APPDATA`) MAY still establish defaults. The decoded config and resolved roots are fixed for the runtime lifetime and feed that runtime's `StateStore`, `PathsService`, plugin trust, and HTTP egress. Runtime code MUST derive Lando paths from that runtime's `PathsService` and `StateStore`, never from process defaults, so a host's relocated roots hold every persistent file the runtime writes; the managed Linux provider's private runtime directory (§5.8.1) is the one exception, kept short under the session runtime base and keyed by the canonical runtime path. Isolated runtimes MUST NOT inherit another runtime's snapshot. Every runtime uses a fixed `LANDO_*` configuration environment, while `HostEnvironment` (`@lando/sdk/services`) carries invocation-scoped environment into runtime provider construction, `ContainerHelperAssets` resolution, and the built-in `env` `SecretStore` so a host that needs different provider or secret settings (`DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `LANDO_TEST_PODMAN_SOCKET`, `LANDO_CONTAINER_HELPER_DIR`, `LANDO_SECRET_*`, etc.) per runtime or concurrent CLI invocation can provide them without mutating `process.env`; multiple runtimes in one process SHOULD still use isolated cache, configuration, data, and plugin roots.

### 16.6 Lifecycle and scopes

Bootstrap, event order, payload schemas, subscriber priorities, and subscriber failure policy are identical in CLI and library modes (§3.2, §11). Event subscriptions complete when their runtime scope closes; hosts MUST scope or supervise subscriber fibers.

- `makeLandoRuntime` returns a scoped Layer and MUST run under a scope-bearing context.
- Provider connections, watchers, streams, listeners, and plugin handles belong to that scope and finalize in LIFO order.
- Interruption MUST propagate through provider operations and finalize acquisition-local work. Interrupting an individual `App` operation MUST NOT close its owning runtime or current managed scope; closing the outer runtime scope finalizes the resources it owns.
- An `App` handle owns a child scope for managed start-state resources. Whole-app `stop`, `restart`, `destroy`, or outer runtime closure ends it. A selected `stop({ services })` keeps it open, because running siblings still hold its workers and sessions. A `destroy` that forgets a claim §12.4 protects for this handle's app ID and root (an unverified applied receipt, a foreign-only owner, or a container claim on another store; §5.3) is not whole-app teardown, even when it also cleans connected inventory for that ID: forgetting does not prove this handle's workers stopped. The handle MUST hold the scope it had. A held scope stays owned by the handle, not detached, and is kept apart from the active scope. A retry of that destroy, including one that finds only connected inventory left for that ID, and any operation that fails before admission do not close it. Forgetting such a claim for a different app ID at the same root, or verified cleanup of one, does not change this handle's outcome either way. A managed launch admitted after a hold (a plain start, a selected rebuild, or a storage reset) owns a new active scope and MUST NOT reuse the held one. A verified `destroy` then finalizes only that active scope: it does not close a held scope or stop a protected worker session the launch reused (§12.4). The end of an ephemeral hook does not stop such a session either, and a session that replaces it carries no hold. Whole-app `stop` and `restart`, a whole-app rebuild once it is past its halt, an intentional scope replacement (reconcile or detach), and outer runtime closure still finalize held scopes. Repeated managed starts converge resources, but init and lifecycle hooks run on every invocation (§6.15). A failed or interrupted managed start keeps the current managed scope and the resources it established (§6.7); the handle retries by converging on them. Every operation that stages a managed scope MUST either transfer it to the handle or close it, including when it is interrupted at any point; only unused staged scopes are discarded before ownership transfer; acquisition-local incomplete resources finalize without releasing app-owned resources.
- Configured scratch apps are materialized in runtime scope and destroyed when it closes (§21). Imperatively acquired scratches retain their returned scope contract.
- Session closure leaves borrowed App ownership unchanged; owned environments and processes follow §22.3 and §22.5.

Captured-handle delegation preserves invocation-local admission without changing the App's retained configuration, provenance, or hook policy (§22.6).

Hosts MAY register programmatic event subscribers, but manifest-declared subscribers are the recommended extension path. `EventService` itself is not replaceable.

#### 16.6.1 Observability hooks

`openLandoRuntime` and `makeLandoRuntime` MUST NOT override a host-provided `Tracer`, `References.CurrentLoggers`, `References.MinimumLogLevel`, `References.TracerEnabled`, or `ErrorReporter`. Lando reads them from the host context and leaves them in place.

- Spans from `runtime.run` and every `App` handle method parent to the host's current span through Effect's parent-span propagation; no option is needed.
- Operation boundaries use `Effect.withErrorReporting`, so defects (never tagged failures) reach the host `ErrorReporter`. Tagged failures stay in the typed error channel.
- With no host-provided values the library is silent: no log output, no reporter calls, and spans go no further than Effect's default tracer.
- The CLI shell installs its own tracer toggle (§8.11.6), log level, and an `ErrorReporter` that feeds the existing bug-report rendering, so both shells share one defect path.

### 16.7 Programmatic CLI invocation

App lifecycle hosts SHOULD use `App` methods. `@lando/core/cli` is the stable command-shaped surface for hosts needing canonical ids, argv policy, schema-validated command input, renderer-independent typed results, or the same native dispatch behavior as the binary (§8.4.1).

- Built-in commands in §8.2 expose Effect operations except installation, interactive diagnostics, interactive-only tether (§10.12.5), interactive project-creation commands, and native-CLI-only consent-receipt management.
- Direct export names follow namespace plus Pascal-cased segments; top-level CLI aliases do not create duplicate exports.
- `appConfig` and `metaConfig` expose their subcommands as nested function namespaces.
- Operations MUST NOT access process stdio or invoke OCLIF. They inherit runtime services through the Effect requirements channel.
- The binary MUST use the same operations; there is no second implementation.
- `runTooling({ name, input?, expectedInputRevision?, ...options })` and `app.tooling(id, options?)` share §8.5.1's input contract: `input` is `ToolingInvocationInput` (RawArgv or NamedMaps), and `expectedInputRevision` is the branded revision from discovery. The old options-level args vector and declaration-array snapshot are replaced. Omitted input means empty RawArgv; retained hosts MUST pass the discovered revision. Named inputs bind once against the invocation-authoritative declaration, preserving omission, false, and empty strings; only argv-only adapters lower them. App handles retain their captured configuration, so this revision check MUST NOT silently reload files behind a handle; an applied-only handle still plans the Landofile at its root before the tooling operation runs (§16.2). A task marked `destructive: true` needs `yes: true` in the options, or the call fails with `CommandConfirmationError` before anything runs (§8.3.1); hosts ask their own user, and Lando never prompts on a library call.
- `appConfig.translate`, `appConfig.detectTranslators`, and `appConfig.listTranslators` are explicit authoring calls. Translation/refresh options MUST follow §7.4.2: explicit refresh may fetch metadata, check is local/read-only, and lifecycle refresh uses local snapshots only.

`apps:create`, `apps:init`, `meta:setup`, `meta:events:follow`, `meta:completion`, `meta:shellenv`, `meta:templates:trust`, and `meta:uninstall` are not exported as command functions. Hosts compose their underlying services, provide `InteractionService` for init, subscribe to `EventService`, or keep installation and interactive consent concerns outside the runtime as applicable.

The optional `invokeOperation` helper from `@lando/core/cli/operations` returns `{ ok: false, error, additionalErrors }` when §8.11.1's annotation-based projection selects a typed primary failure. `additionalErrors` is always present, possibly empty, with `{ role, error }` entries. These values remain host-owned, without serialization or automatic redaction; `renderError` receives only the primary failure. An elected typed primary (§8.11.1), which the runtime turned into a defect because cleanup or a sibling also failed, is returned only when the caller's optional `isError` guard accepts it, so `error` and `renderError` never receive an unproven value. Projected defects and unaccepted elected primaries propagate as defects with the original Cause attached; interruption-only causes stay interruptions.

### 16.8 Testing

`@lando/core/testing` is supported for core and embedding hosts.

| Export | Contract |
|---|---|
| `TestRuntime` | Deterministic runtime satisfying every default §3.4 service with in-memory implementations. |
| `provideTestRuntime` | Builds a test runtime with explicit service overrides. |
| `TestRuntimeProvider` | Inspectable in-memory provider satisfying the §13.1 provider contract suite. |
| `TestManagedFileStore` | In-memory managed-file fixture. |
| `TestHttpClient` | Seeded, recording, redacting HTTP fixture with no network access. |
| `TestDownloader` | Checksum-addressed in-memory artifact fixture. |
| `withLandofile` | Injects decoded or textual Landofile input into the test runtime. |
| `expectEvent` | Asserts that a matching event arrives. |
| `waitForEvent` | Typed composable wrapper over `EventService.waitFor`. |
| `TestInteractionService` | Supplies seeded answers, records prompts, and never reads stdin. |
| `recordedEvents` | Returns captured redacted lifecycle events. |
| `ScenarioContext` | Guide runtime with foreground `runCli` and scoped child `startCli` (§19.4). |
| `ScenarioProcessError`, `ScenarioStartOptions`, `ScenarioCliProcess` | Tagged failure, launch options, and scoped child handle used by `ScenarioContext.startCli`. |
| `TestClock`, `TestRandom` | Effect test primitives wired through the runtime. |

`TestRuntime` MUST NOT touch the host filesystem without an explicit override and MUST NOT make network calls. Every export MUST carry API documentation. `@lando/core/testing` is API-stable wherever it is published; its publication status is tracked in the ROADMAP (§13.7).

### 16.9 Versioning and compatibility

- `@lando/core` follows strict semver (§13.7); listed public entry points bound the major version.
- Hosts pin a compatible major; patch and minor releases are non-breaking.
- Manifest plugins are compatibility-checked through `requires."@lando/core"`; hosts supplying raw Layers own compatibility.
- Persisted schemas and caches carry version discriminators; hosts retaining caches across versions MUST honor §12.2.
- Docs component/redaction entry points are unstable; the core runtime, services, schema, errors, events, paths, landofile, and CLI entry points are semver-stable within a major.
- Unreleased endpoint and route-filter discriminators use `kind` on authored, plan, and applied surfaces (`EndpointPlan.kind`, `RouteFilter.kind`, `RouteFilterKind`); plugin `declareEndpoints` returns encoded `EndpointDeclaration` wire values. Applied-state v7 migrates to v8 on read; the current app-plan cache revision and the current scratch desired-plan envelope (§12.1) discard older frames. There is no live dual-key API (§18.1, §5.5.2, §12.1).

### 16.10 Non-goals

The library does not provide a Promise facade, synchronous API, browser build, Node runtime compatibility, cross-runtime resource sharing, plugin hot reload, stable access to unlisted internals, or a replaceable `EventService`. Multiple isolated runtimes MAY coexist, but changing a plugin set requires closing and rebuilding its runtime scope.

---
