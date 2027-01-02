# Lando v4: Architecture Specification (Index)

> **Status:** Authored architecture planning contract, not a shipped artifact or evidence of implementation. It states the intended design when code differs; runtime compatibility remains governed by published contracts. Implementation status and release bars belong only in [`ROADMAP.md`](./ROADMAP.md); a release stage never puts specified work out of scope.
> **Audience:** Lando Core maintainers, plugin authors, contributors, and embedding hosts integrating `@lando/core` as a library.

This is an architecture-level specification: every public contract (services, schemas, errors, events, commands, manifest keys, and invariants) is named and its rules stated; shapes, bodies, and mechanics live in code and generated reference docs.

The specification lives in twenty-two focused parts. Files are canonical; **cross-references use stable `§N` section numbers independent of file numbers**, so a reference such as §4.2 remains valid when parts move. Use the topic lookup to map a section to its part.

The split is almost one section per file, with these principled merges and additions:

- **§1 + §14** share part 01 because mission, tenets, non-goals, and open decisions define the same boundary from opposite sides.
- **§3 + §11** share part 03 because lifecycle events are part of runtime architecture.
- **§16** is filed as part 09, between CLI and plugins, because the library is the CLI's peer imperative shell.
- **§17** is filed as part 15, after the appendices, because build and release engineering operationalize §13 distribution and quality policy.
- **§18** is filed as part 16 because one cross-cutting contract governs deprecation across every public surface.
- **§19** is filed as part 17 because executable guides connect authored documentation to §13 scenario testing.
- **§20** is filed as part 18 because the global app is a cross-cutting per-installation app used by routing and shared services.
- **§21** is filed as part 19 because scratch apps are scope-bounded peers to user and global apps with distinct identity and persistence rules.
- **§22** is filed as part 20 because programmable execution composes existing environments, operations, and scopes without changing Lando's local-development focus.
- **§23** is filed as part 21 because templates compose recipes, the template engine, source acquisition, scratch apps, and execution sessions into project generation.
- **§24** is filed as part 22 because agent-based development composes profiles, pluggable `AgentProvider` sandboxes, egress/secret isolation, Streamable HTTP MCP, private tunnels, app checkpoints, worktree environments, verification browsers, and observability without coupling core to any specific coding-agent vendor.

---

## Read in this order

| # | File | `§N` | Theme |
|---|---|---|---|
| 01 | [`01-mission-and-tenets.md`](./01-mission-and-tenets.md) | §1 + §14 | Defines the product mission, non-negotiable tenets, core ownership boundary, default distribution, non-goals, and open decisions. |
| 02 | [`02-toolchain.md`](./02-toolchain.md) | §2 | Sets Bun, TypeScript, Effect, schema, dependency, performance, dispatcher, documentation, and package-surface rules. |
| 03 | [`03-architecture.md`](./03-architecture.md) | §3 + §11 | Defines runtime layers, bootstrap levels, core Effect services, imperative shells, redaction, the event taxonomy, subscriber model, and lifecycle ordering. |
| 04 | [`04-pluggability.md`](./04-pluggability.md) | §4 | Catalogs every replaceable abstraction, its service tag and default, selection precedence, manifest registration, and mandatory plugin guarantees. |
| 05 | [`05-runtime-providers.md`](./05-runtime-providers.md) | §5 | Specifies the provider contract, capability negotiation, provider-neutral plans, create-config recreate, ownership teardown, Compose boundary, error family, bundled providers, and one-provider-per-app limit. |
| 06 | [`06-services.md`](./06-services.md) | §6 | Defines service bases and configuration, mounts, storage, routes, environment, types and features, the canonical catalog, build orchestration, lifecycle commands, and log sources. |
| 07 | [`07-landofile-and-config.md`](./07-landofile-and-config.md) | §7 | Covers Landofile discovery and merge, expressions and templates, translation, global config, includes, environment overrides, schema publication, and canonical serialization. |
| 08 | [`08-cli-and-tooling.md`](./08-cli-and-tooling.md) | §8 | Defines command identity and dispatch, built-ins, tooling, recipes, rendering, interaction, help, and machine-readable output. |
| 09 | [`09-embedding.md`](./09-embedding.md) | §16 | Defines the Effect-native library API, runtime and app handles, plugin/config policy, scope ownership, programmatic CLI access, testing exports, and compatibility. |
| 10 | [`10-plugins.md`](./10-plugins.md) | §9 | Defines plugin identity, discovery, manifest keys, contribution surfaces, install and loading policy, constrained context, and authoring commands. |
| 11 | [`11-subsystems.md`](./11-subsystems.md) | §10 | Specifies networking, routing, tunnels, trust and downloads (including Linux browser trust refresh at app start), SSH, probes, file sync, setup, diagnostics, host proxy, data movement, managed files, remote sync with code sync and vendor tools, browser authorization, MCP, and container egress proxy. |
| 12 | [`12-caches-and-persistence.md`](./12-caches-and-persistence.md) | §12 | Catalogs caches and persistent artifacts, encoding and atomicity, managed-file transactions, the durable ownership manifest, hot-path budgets, offline state, and `StateStore`. |
| 13 | [`13-testing-and-distribution.md`](./13-testing-and-distribution.md) | §13 | Defines test layers, schema/type/quality gates, synchronized binary and library distribution, CI cadences, release channels, and boundary enforcement. |
| 14 | [`14-appendices.md`](./14-appendices.md) | §15 | Provides provider-neutral terminology, forbidden dependencies, the source-derived acceptance checklist, historical dispatcher rationale, and glossary. |
| 15 | [`15-binary-build-and-release.md`](./15-binary-build-and-release.md) | §17 | Defines release stages, codegen ownership, embedded assets, signing, supply-chain artifacts, self-update, installation, release CI, and shipping criteria. |
| 16 | [`16-deprecation-and-surface-evolution.md`](./16-deprecation-and-surface-evolution.md) | §18 | Defines one deprecation notice and service model, event propagation, surface ownership matrix, renderer behavior, removal policy, and gates. |
| 17 | [`17-executable-tutorials.md`](./17-executable-tutorials.md) | §19 | Defines prose-first executable guides, typed components, scenario context, transcripts, codegen, source maps, lint, recipe README generation, and variants. |
| 18 | [`18-global-app.md`](./18-global-app.md) | §20 | Defines global-app identity and Landofile, plugin contributions, lifecycle and CLI, networking, storage, proxy realization, errors, and non-goals. |
| 19 | [`19-scratch-apps.md`](./19-scratch-apps.md) | §21 | Defines scratch identity and sources, the fork copy content contract, scoped lifecycle, isolation and the independent cwd bind, storage rewriting, routing, CLI and library access, cleanup, errors, and non-goals. |
| 20 | [`20-programmable-execution.md`](./20-programmable-execution.md) | §22 | Defines opt-in execution sessions, borrowed/owned environments, programmatic configuration, admission, process handles, private artifacts, and local-development compatibility. |
| 21 | [`21-templates-and-create.md`](./21-templates-and-create.md) | §23 | Defines templates, `lando create`, the shared source locator and reviewed index, questions, file rendering and merges, steps and step environments, composition, consent, interrupted creates, and plugin extension points. |
| 22 | [`22-agent-development.md`](./22-agent-development.md) | §24 | Defines the vendor-neutral agent-based development foundation: service profiles, `AgentProvider` sandboxes, the secret-injecting `EgressProxy`, Streamable HTTP MCP, private-by-default tunnels, multi-store app checkpoints, parallel worktree environments, pre-trusted verification browsers, observability, and onboarding. |

---

## Topic lookup

If you are looking for a public surface or policy:

| Topic | Part | Section |
|---|---|---|
| Mission, product definition, and architectural tenets | 01 | §1.1 + §1.2 |
| Core ownership boundaries | 01 | §1.3 |
| Default plugins and distribution forms | 01 | §1.4 |
| Product non-goals | 01 | §14.1 |
| Open and deferred decisions | 01 | §14.2 |
| Bun policies and performance budgets | 02 | §2.1 |
| Private Bun self-execution over `ProcessRunner`, recursion guard, child completion, single machine envelope, output caps, and stdin policy | 02 + 03 + 08 | §2.1 + §3.4 + §8.2.4 |
| `PluginPackageOperationError`, `PluginOperationError`, and the failed-operation mutation boundary | 08 + 10 | §8.2.4 + §9.6 |
| TypeScript policy | 02 | §2.2 |
| Native command dispatcher choice | 02 | §2.3 |
| Effect runtime, schema validation, compiled decoders, logging, and docs rules | 02 | §2.4 + §2.5 |
| Forbidden runtime dependencies | 02 | §2.6 |
| `@lando/core` package exports | 02 | §2.7 |
| Runtime layers, dependency direction, and source layout | 03 | §3.1 + §3.3 |
| Private `@lando/git` inspection and transports, `@lando/source-acquisition` Git locators and commit store | 03 + 12 + 21 | §3.3 + §12.8 + §23.3 |
| Bootstrap levels and fast paths | 03 | §3.2 |
| Core Effect service tags | 03 | §3.4 |
| Host execution directory identity, environment snapshots, and PWD precedence | 03 | §3.4 |
| Lifecycle event scopes, safe `flags` projection, sensitive flag registration, and names | 03 | §3.5 |
| CLI and embedding imperative shells | 03 | §3.6 |
| Canonical secret and PII redaction, user-chosen names (`userNamedKeys`), colliding dynamic key disambiguation (`resolveRedactedObjectKey`), unified input secret collection (`collectSensitiveInputTokens`), host-environment value check, vendor token formats, flag values, program text and token counts, other readings of the text (JSON strings, terminal sequences, shell words, quoted messages), result documents (`ResultDocument`), and unified direct/event human result redaction | 03 | §3.7 |
| `EventService` operations and history | 03 | §11.1 |
| Event payload schema family | 03 | §11.2 |
| Subscriber priority, selectors, and factories | 03 | §11.3 |
| Standard lifecycle sequence, hot-path events, subscriber failures and `LANDO_PLUGIN_SUBSCRIBERS_UNAVAILABLE` | 03 | §11.4 + §11.5 + §11.6 |
| Replaceable abstractions, including endpoint declaration and route filter contributions | 04 | §4.2 |
| Implementation selection precedence | 04 | §4.3 |
| Plugin manifest contribution registration | 04 | §4.4 |
| Mandatory abstraction guarantees | 04 | §4.5 |
| `RuntimeProvider` service and capability schema | 05 | §5.3 + §5.4 |
| Podman storage identity (`lando-storage-identity-v1`, `RuntimeProvider.readEngineIdentity`), engine-bound approvals and record-only teardown | 05 + 12 | §5.3 + §5.3.1 + §5.8.2 + §12.4 |
| Native volume snapshots: `VolumeSnapshotRef.engine` (since `SnapshotInfo` v5), `inspectVolumeSnapshot`, `VolumeSnapshotInspection`, immutable image IDs and engine-bound removal (`expectedEngine`) | 05 + 11 + 12 | §5.3 + §10.11.2 + §12.4 |
| Record-only snapshot forget (`meta:snapshots:forget`): offline eligibility, checkpoint, pending-removal and retained-cleanup refusals, image left unchecked | 08 + 11 | §8.2 + §10.11.2 |
| Multi-apply activation scope: `ApplyOptions.activationServices`, earlier-wave dependency gates and requiredness across waves | 05 + 06 | §5.3 + §6.7 |
| Exec completion when the container run ends mid-command (`ExecExit`, `ExecContainerEnded`) and the `LANDO_EXEC_CONTAINER_ENDED` warning | 05 + 08 | §5.3 + §8.11.1 |
| Stable creation-time helper mount, single supervised exec with framed stdin for TTY and non-TTY commands (helper-owned pty for TTY), keyboard attachment and quiet SIGINT presentation, cancellation/disconnect join budget, normal background descendants, missing-mount refusal, `CommandSpec.raw`, and managed Windows limitation | 05 + 08 + 20 | §5.3 + §5.8.1 + §8.4.1 + §22.5 |
| Early volume creation receipts, seed eligibility after failed apply, and fresh-volume root initialization (`VolumeRootInitialization`, `VolumeRootInitializationPhase`) | 05 + 11 + 12 | §5.3 + §5.5.2 + §10.7 + §12.7.2 |
| Observed-state teardown, invalid configuration, and orphan cleanup | 05 | §5.3.1 |
| Leftovers: containers outside the applied record in `list`, `logs`, `info`, and selected `stop`, `restart`, and `rebuild` | 05 + 06 + 08 + 18 + 19 | §5.3.1 + §6.10 + §6.15 + §8.2 + §20.7 + §21.10 |
| `LogTarget.containerId`: console logs of one listed container without a plan | 05 | §5.3 |
| Container create-config identity and ordinary apply recreate | 05 | §5.3.2 |
| Shutdown observations: `ServiceShutdownObservation`, `FileSyncQuiesceResult`, optional `shutdownObservations` on teardown receipts, no graceful/forced verdict | 05 | §5.3.3 |
| Stop deadline: every stop bounded by the container's own grace plus a margin, and no forced removal after an unanswered stop | 05 | §5.3.3 |
| Durable ownership manifest and verified teardown cleanup | 05 + 12 | §5.3.1 + §12.4.2 |
| `AppPlan` and `ServicePlan` schema families; applied-state v1–v29 readers, v7-to-v8 `kind` migration, v9 `keepAlive` intent, v10 `RouteText` environments, v11 event-intent removal, v12 planned ports, v13 route-fact members, v14 optional database version intent, v15 `publicPort` and `scheme` members, v16 service dotenv intent, v17 plan-level `primaryService` replacing per-service `primary` flag, v18 `inline` mount members, v19 optional parked services (v17 and v18 frames decode unchanged, keeping `primaryService`), v20 bind `syncOwner` and `generated-job` file-sync reason, v21 `VolumeMountPlan.initialization` for provider fresh-volume root initialization, v22 required `ServicePlan.processUser` main-process identity projected from older records, v23 optional `ServicePlan.documentRoot`, v24 binary database version records, v25 optional `ServicePlan.keyValueEndpoint`, v26 optional `ServicePlan.secretFiles` and `ServicePlan.buildSecrets`, v27 `scratch-app` file-sync reason, v28 optional `imageVersion` and `imageId` on `ServicePlan.dataVersion.series` and a `ServiceDataMigration` upgrade policy, strict applied-map writers, newer-format protection on the stamp alone (`AppliedStateVersionError`), required contribution and registry inventory and targeted strict read | 05 | §5.3.1 + §5.5 + §5.5.2 |
| Runtime-owned helper creation mount, logical/applied-plan exclusion, non-root cache permissions, and file-log delivery | 05 + 06 + 12 | §5.5 + §6.2.1 + §6.4 + §6.14.3 + §12.1 |
| Assignment names (environment, labels, build arguments), environment values and executable-plan eligibility | 05 + 07 | §5.5.2 + §7.3.1 |
| Engine liveness: pings behind slow requests and the `engine-liveness` failure | 05 | §5.7 |
| Provider extensions and error family, including `AppliedStateVersionError`, `ServiceStartError.publishRefusal`, and `mapStreamCause` | 05 | §5.6 + §5.7 |
| Bundled providers (managed init helper ownership, existing-runtime rescue) and multi-provider non-goal | 05 | §5.8 + §5.9 |
| Service bases and common service schema, including `extraArgs` | 06 | §6.1 + §6.2 |
| Native container init: one authored `init` key, canonical `ServicePlan.init`, base default, opt-out, `serviceInit` capability, signal guarantees, and command supervision eligibility (including derived workers) | 06 | §6.2.1 |
| Scheduled jobs: per-service `schedule`, schedule text and cadence, clock changes, per-job overlap, the helper scheduler (`schedule-serve`) and manual-run client (`schedule-run`) contracts, the state directory and run record with output tails, timezone and built-in zone data, identity, sidecar grouping and naming, and the `schedule:list` (bound copy-out, host-side tail redaction) / `schedule:run` commands | 01 + 05 + 06 + 08 + 11 + 15 | §1.4 + §5.3 + §6.2.2 + §8.2.8 + §10.14 + §17.3 |
| Project user, main process user, and user-command execution identity | 05 + 06 + 08 | §5.3.2 + §5.5 + §6.2.3 + §6.10 + §8.12 |
| App primary service: top-level `primary` over sole-service and `web` defaults, `unknown-primary-service` validation, and desired or observed `ServiceInfo.primary` projection | 06 | §6.2.5 |
| Authored derived services: `from`, process replacement, command supervision, stop-setting inheritance and overrides, shared builds and mounted dependencies, independent selection, app-build waves (`ApplyOptions.activationServices`) and accelerated recovery | 06 + 11 | §6.2.1 + §6.2.7 + §6.7 + §10.6.3 |
| Artifact build contract and authored versus decoded inline Dockerfile spelling | 06 | §6.3 |
| App mounts and mount realization | 06 | §6.4 |
| Authored inline mounts and `configs.<name>.content` | 06 + 07 | §6.2 + §6.4 + §7.2 |
| Project `secrets:` table, secret files (`SecretFileSource`, `SecretFilePlan`, `secretFiles`, `readContainerSecrets`), their delivery, read-back, and masking | 03 + 05 + 06 | §3.7 + §5.3 + §5.4 + §5.5.2 + §6.4.1 |
| Build secrets (`BuildSecretPlan`, `buildSecrets`, `ArtifactBuildRequest.secrets`) and their layer cache rule | 05 + 06 | §5.4 + §6.3 + §6.13.5 |
| File-sync eligibility, shared policy, and provider prepared-volume support | 04 + 05 | §4.3 + §4.4 + §5.4 |
| Canonical file-sync execution bundle and retained flat session history | 06 | §6.4 |
| Current/recorded app names, retained data name, and planned/applied project-file policy in info | 06 | §6.10 |
| Storage scopes, ownership proof and selection, labels, and cache volumes | 06 | §6.5 |
| Image `VOLUME` paths without storage, type-owned storage, and `LANDO_IMAGE_VOLUME_UNMAPPED` | 06 | §6.5 |
| `ServiceFeatureContext.addStorage` ownership intent (`planned-user`, `each-writer`) and shared-cache writer directories | 06 | §6.5.2 + §6.2.3 + §6.12.1 |
| Logical endpoint identity, authored endpoint shorthand and `kind` objects, plan and applied `kind` discriminators, mandatory endpoint normalization with route-declared numeric HTTP listeners, hostnames, numeric-last-label route and default-domain policy, one-label `router.defaultDomain`, single-label HTTPS wildcard coverage, routes, `RouteFilter.kind`, and cross-app priority | 06 | §6.6 |
| Independent native healthcheck and lifecycle readiness authoring, defaults, disabling, authored TCP follow-up override precedence, credential-driven SQL Server `unhealthy` startup rows, terminal dependency evidence, observed listener diagnosis, and start-failure retention | 06 | §6.7 |
| Healthy-dependency exit watcher re-arming across an expected restart, 250 ms inspection cadence, `restarting` observation, the continuous-exit quiet window, terminal settlement, `dependencyExit` evidence (`restartCount`, `previousExitCode`, `exitCode`), and retained probe budget | 05 + 06 + 13 | §5.3 + §6.7 + §13.1 |
| Supervision restart detection from a restart count or newer start time, barrier restart-policy re-verification before warning and final settlement, `startFailure` start-guard evidence, and the `LANDO_SERVICE_RESTARTING` `restartCount` context | 05 + 06 + 08 + 11 | §5.3 + §6.7 + §8.11.1 + §10.5.1 |
| Retirement of the public `HealthcheckRunner` service tag and test contract; engine-owned healthcheck execution follows the selected provider | 03 + 04 + 06 + 10 + 11 + 16 | §3.4 + §4.2 + §6.7 + §9.4 + §9.5 + §10.5.1 + §18.1 |
| Engine readiness-attempt delegation, provider start-graph ownership, and private bounded capture | 05 + 11 | §5.3 + §10.5.1 |
| Native-health observations (including who schedules native checks, `serviceHealth`, and the managed Linux runtime's in-service scheduler) and readiness configuration metadata, without last-proof inference | 05 + 06 | §5.4 + §5.8.1 + §6.10 |
| Certificates and trust injection; the proxy services and image builds receive, `NO_PROXY`, and `LANDO_BUILD_PROXY_UNREACHABLE` | 06 | §6.8 |
| Service environment precedence, reserved variables, and agent context | 06 | §6.9 |
| `ServiceInfo`, `StartedService.artifact` image outcome, scoped `ServiceConnection`, `ServiceRoute`, and `ScratchPublishedRoute` | 06 + 19 | §6.10 + §6.13.5 + §21.10 |
| `ServiceInfo.restartCount`, `ServiceInfo.startedAt`, `ServiceInfo.exitCode`, and `ServiceInfo.oomKilled`: policy restarts, the last container start, and an exited container's code and out-of-memory report, observed from the provider inspect info already makes | 05 + 06 | §5.3 + §6.10 |
| `ServiceInfo.removedFromLandofile`, omission of absent removed services, and explicit selection refusal | 06 | §6.10 |
| `InfoAppResult.appliedStateIssue` for a protected applied-state record | 05 + 06 + 08 | §5.5.2 + §6.10 + §8.2 |
| `ServiceType` (including planned primary listen-port selection), `ServiceFeature`, and `AppFeature` contracts | 06 | §6.11 |
| Shared app-feature activation, selection, read-only views, declared-write resolution (`mutates`, `forEachMutable`), undeclared-write refusal, and mutation-conflict rules (`@lando/sdk/app-features`), used by planning and the app-feature contract kit | 06 + 09 | §6.11.4 + §16.2 |
| Provider-independent service/app endpoint declarations (`EndpointDeclaration.Encoded`, strict decode once, tagged feature failures), effective numeric route declarations before application, finalization replay from original inputs, immutable selection facts, and non-endpoint application | 06 | §6.11.0 + §6.11.4 |
| Read-only service-type resolution metadata in app-feature declaration and application | 06 | §6.11.4 |
| Generated companion services: `addClonedService`, `AppFeatureCloneError`, the shell requirement (`extraBuildSteps`, `requiresShell`), shared and non-inherited parent facts, naming, provenance, selection, and removal | 06 | §6.11.4 + §6.11.5 |
| In-build acquisition of pinned third-party artifacts by Lando-contributed build steps | 06 + 11 | §6.13.3 + §10.3.3 |
| Final effective feature validation, explicit field claims, structured feature issues, and `service.settings` lint warnings | 06 | §6.11.0 + §6.11.4 |
| Service-type configuration issues and service-relative paths | 06 | §6.11 |
| Explicit webroot declarations, pre-cache diagnostics, and language root context | 06 | §6.11.0 + §6.12.2 |
| Authored versus resolved service credentials, `connectionUrl`, and explicit credential claims | 06 | §6.11 + §6.12.4 |
| Catalog database credential convergence on activation, managed `lando_admin`, MySQL/MariaDB scoped test-schema grants, native-container-bound writes, `credentialChanges`, `db:creds:apply`, and observe-only doctor | 05 + 06 + 08 + 11 | §5.3 + §6.12.4 + §6.15 + §8.3.1 + §10.7 + §10.9.1 |
| Credential-free catalog database liveness probes and SQL Server stock process/health | 06 | §6.7 + §6.12.1 |
| SQL helpers: `db:import` confirmation, `db:seed` eligibility, database emptiness checks, and logical dumps | 11 | §10.7 |
| MySQL and MariaDB client environment: `MYSQL_PWD` projection and the UTF-8 client default (`--default-character-set=utf8mb4`) | 06 | §6.12.4 |
| Default database name, system-database refusal, `service.system-database`, remembered convergence failures, and `LANDO_DATABASE_CREDENTIAL_RETRY_NOT_RECORDED` | 06 + 07 + 08 + 11 + 12 | §6.12.4 + §7.8 + §8.2.1 + §8.11.1 + §10.7 + §12.4 + §12.7.2 |
| `DatabaseCredentialConvergence` SDK port and `UserAppResolver` | 03 + 09 + 10 | §3.2 + §3.4 + §9.2 + §16.3 |
| Private database admin seed and unchanged applied-state version | 05 + 12 | §5.5.2 + §12.4 |
| MCP never-allow for `db:creds:apply` and lifecycle convergence distinction | 11 | §10.14 |
| Canonical service-type catalog and credentials | 06 | §6.12 |
| Stock Python project environment, mount precedence, and Django and FastAPI recipe contracts | 06 + 08 | §6.4 + §6.5 + §6.12.1 + §8.8.10 |
| MySQL and MariaDB `cnf` and PostgreSQL `conf` settings keys (delivery, precedence, validation) and the MySQL and PostgreSQL first-start checks | 06 | §6.12.1 |
| Tomcat catalog configuration and custom-image ownership | 06 | §6.12.1 |
| PHP resolved runtime policy, `framework: wordpress` WP-CLI environment and global config, `framework: symfony` front-controller routing, default non-root home, custom-image/build ownership, retained explicit tooling, the stock prerequisites build (unpinned Debian packages, parallel extensions), stock Xdebug release selection, `extensions`, its catalog and how PECL releases compile, the Composer hint for a missing extension and its mounted name list, `xdebug` and per-service `xdebug:<service>` tasks, PHP baseline (development defaults and security mitigations), the `ini` settings key and its size-limit advice, `xhprof` with the `xhgui` service, its `xhprof:<service>` tasks, and the `profile:list` / `profile:show` commands, and Mailpit sender diagnostics | 06 + 08 + 11 | §6.12.2 + §6.12.5 + §8.2.9 + §10.14 |
| Primary listen-port authority, native-variable validation, reserved ports, and Lando-owned clients | 06 | §6.2 + §6.12.1 |
| MinIO console ports and effective Mailpit/MailHog secondary listeners | 06 | §6.12.1 |
| Explicit MinIO BYO image/build and typed mail wildcard-bind reachability | 06 | §6.12.1 |
| `BuildOrchestrator`, `BuildPlan`, owner-scoped results and transcripts, app-step settlement, container-bound app-step reuse, and errors | 06 + 05 + 12 | §6.13 + §5.3 + §12.1 |
| Whole-app and selected start, convergence, failure warning, restart, rebuild, selected stop, and physical-volume lock policy | 06 | §6.15 |
| Dry run of start, restart, and rebuild: `--dry-run`, `App.previewChanges`, `PreviewAppResult`, `PreviewedSecret`, `ServiceChangePreview`, `RuntimeProvider.previewApply`, and `RuntimeProvider.findArtifact` | 03 + 05 + 06 + 08 + 09 | §5.3 + §6.4.1 + §6.15 + §8.2 + §11.6 + §16.2 |
| Dry run of `app:destroy` and `app:worktree:destroy`: `--dry-run`, `DestroyPreview`, resource selection, observed inventory, unknown catalog counts, required purge evidence, deferred checks, event-step preview exemptions, `in-use.lck` skip, and Git removal preflight | 03 + 07 + 08 + 12 + 22 | §7.8 + §7.9 + §8.2 + §8.5.2.1 + §11.6 + §12.7 + §24.8 |
| Database version checks with or without a container (`ServiceDataVersionError`, `LANDO_DATABASE_VERSION_UNVERIFIED`), version records, the version an image states, and upgrade restore points (`ServiceRestorePointError`) | 06 + 05 | §6.11 + §6.12 + §6.15 + §5.3 |
| Moving database data to another version: `ServiceDataMigration`, `ServiceDataMigrationError`, `LANDO_DATABASE_MIGRATION_NOTES`, `DataMover.upgradeVolume`, and unsettled data changes | 06 + 11 + 12 | §6.12.1 + §6.15 + §10.11.1 + §12.4 |
| Going back to a database restore point: `--restore-point`, `ServiceDataVersionError.restorePoint`, `LANDO_RESTORE_POINT_NOT_NEEDED`, `undoPoints`, and the MCP question | 06 + 08 + 11 | §6.15 + §8.2 + §8.11 + §10.14 |
| Parked services: `start --park`, `StartAppOptions.park`, tooling `whenStopped`, refusals (`ServiceParkError`), the parked process contract and holder, `parkedServices` capability, parked observation, and convergence | 06 + 05 + 08 + 09 + 11 | §6.2.6 + §5.3 + §5.3.2 + §5.4 + §8.2 + §8.5.1 + §8.6 + §16.3 + §10.6.3 |
| Storage reset (`storage:reset`, `App.storage.reset`): store selection, volume proof and holders, approval, selected-start recovery, and failure advice | 06 + 05 + 08 + 09 + 11 | §6.5.2 + §6.15 + §5.3 + §8.2 + §16.2 + §10.6.3 |
| Storage inventory and prune (`storage:list`, `storage:prune`, `App.storage.list`/`prune`, doctor `unused-volumes`): opaque approval tokens for exact prune consent via CLI, library, or MCP; `unmatchedApprovals` result | 06 + 05 + 08 + 09 + 11 + 12 | §6.15 + §5.3.1 + §8.2 + §16.2 + §10.9 + §10.14 + §12 |
| Volume removal outcomes and receipt settlement (`RuntimeProvider.removeVolume`, `VolumeReceipts`) | 05 + 06 | §5.3 + §6.15 |
| Missing-root file-sync cleanup (`inspectRecordedFileSyncDisposal`, `prepareRecordedFileSyncDisposal`) | 05 + 08 + 11 | §5.3.1 + §8.2 + §10.6.3 |
| Orphaned data roots (`apps:gc` `orphanedDataRoots` / `--approve`, `listDataRootResources` / `removeDataRootResource`, doctor `orphaned-data-root`) | 05 + 08 + 11 | §5.3.1 + §5.4 + §8.2 + §10.2.3 + §10.9 |
| `DataRootResource` provider schema for labeled containers and networks | 05 | §5.4 |
| `DataRootResourceRemoval` provider removal outcome schema | 05 | §5.4 |
| `OrphanedDataRoot` `apps:gc` orphaned data-root row schema | 05 + 08 | §5.3.1 + §8.2 |
| `OrphanScan` `apps:gc` orphan scan status schema | 08 | §8.2 |
| `OrphanOutcome` `apps:gc` orphan reclaim outcome schema | 08 | §8.2 |
| Private runtime storage reclaim (`apps:gc` `runtimeStorage` / `--approve`, `privateStorageReclaim`, `inspectReclaimableStorage` / `removeReclaimableStorage`, doctor `reclaimable-runtime-storage`) | 05 + 08 + 11 | §5.3 + §5.4 + §8.2 + §10.9 |
| `ReclaimableStorageItem` provider schema for one dangling private runtime item | 05 | §5.3 + §5.4 |
| `ReclaimableStorageInventory` provider private runtime storage inventory schema | 05 | §5.3 + §5.4 |
| `ReclaimableStorageItemOutcome` provider schema for one runtime storage item removal outcome | 05 | §5.3 + §5.4 |
| `ReclaimableStorageRemoval` provider private runtime storage removal outcome schema | 05 | §5.3 + §5.4 |
| `ReclaimableStorageScan` `apps:gc` runtime storage scan status schema | 08 | §8.2 |
| `RuntimeStorageRow` `apps:gc` runtime storage row schema | 08 | §8.2 |
| `RuntimeStorageItemOutcome` `apps:gc` runtime storage item outcome schema | 08 | §8.2 |
| `RuntimeStorageOutcome` `apps:gc` runtime storage removal outcome schema | 08 | §8.2 |
| Missing app roots known only from ownership hints, host workers, command caches, data identity or retained backups (`apps:gc` `appCaches` / `recovery` / `--approve` / `unreadableRecords` / `unattributableRecords`, doctor `missing-app-root`) | 07 + 08 + 11 + 12 | §7.4 + §8.2 + §10.9 + §10.11.3 + §12.4 + §12.7.2 |
| Host-side app record retirement (`LANDO_APP_RECORD_NOT_REMOVED`, `forgetDisposal`) | 11 + 12 | §10.6.1 + §12.4 |
| Service `dotenv`, activation and scratch/global warnings, `ensureBlock`, and Laravel scaffold seeding | 06 + 07 + 08 + 11 | §6.2 + §6.15 + §7.3.1 + §8.8.10 + §10.13 |
| Framework/recipe test-environment isolation: unset `RAILS_ENV`/`DJANGO_SETTINGS_MODULE`/`FLASK_APP`/`NODE_ENV`, Rails libpq variables and `app_development` default, and Symfony Doctrine test-schema isolation | 06 + 08 | §6.12.2 + §6.12.4 + §8.8.10 |
| User-app admission order, single admission for whole-app restart and rebuild, and the activation applier | 06 + 11 | §6.15 + §10.3 |
| Pathless console aliases, pipe selection, file followers, and PHP Apache/FPM routing | 06 | §6.10 + §6.14 |
| Log files a provider cannot read: required-source planning refusal, skipped or refused reads, and the `LANDO_LOG_SOURCES_SKIPPED` warning | 05 + 06 + 08 | §5.2 + §6.14.3 + §8.2 + §8.11.1 |
| Library log follow (`App.logs`): live delivery, arrival merging, backpressure, provider stream release, and raw lines | 06 + 09 | §6.14.4 + §6.14.5 + §16.3 |
| Landofile discovery and file forms | 07 | §7.1 |
| Host-owned SDK and Effect modules for author code | 07 | §7.1.1 |
| Six-layer Landofile merge, service `environment`, `labels`, `build.args` and tooling `env` by name, endpoint alias, filter-kind, and PHP `extensions` identities, form and kind replacement, empty-list clearing, and effective-only route listener derivation | 07 | §7.2 |
| Conditional Landofile `variants`, recipe and environment switches, merge order, indexed edits and inspection | 07 + 08 | §7.2 + §8.2.1 |
| Private overrides: per-user Git excludes, setup and uninstall ownership, start, lint and doctor warnings | 06 + 07 + 11 | §6.15 + §7.2 + §7.8 + §10.8 + §10.9 |
| Compilation carrier and evaluation stages | 07 | §7.2.1 |
| External file loading, expressions, and templates | 07 | §7.3 |
| Landofile self-port scope, planner text rendering, and deferred list-form `extra_hosts` | 07 | §7.3.1 |
| Landofile self port, public service route facts, and activation evidence | 06 + 07 + 12 + 19 | §6.11 + §7.3.1 + §7.3.1.1 + §12.1 + §21.9 |
| `AppIdCollisionError` recovery, checkout-local rename commands, manual edits, and destructive choices | 07 + 08 | §7.4 + §8.2.1 |
| Top-level Landofile and Compose-subset keys, per-folder data identity, rename reconciliation, and retirement notices | 07 | §7.4 |
| Config translation contracts, diagnostics, Lando 3 proxy selector lowering, and PHP extension migration notes and opt-in restoration | 07 | §7.4.1 |
| Translation sources, `translate:` refresh, and drift | 07 | §7.4.2 |
| Global config keys, invocation-scoped source acquisition, runtime decoding, fresh reads, load warnings, and root resolution | 07 + 09 | §7.5 + §7.5.1 + §16.5 |
| Renamed config keys and `key.renamed` suggestions | 07 + 16 | §7.5 + §7.8 + §18.1 |
| Service `tls` and `outboundProxy`, and the global trust and proxy defaults they override | 06 + 11 | §6.8 + §10.3 |
| Shared lexical and physical path containment, strict descendants, and native or explicit platform semantics | 07 | §7.5.1 |
| Environment override naming and operation-lock timeout | 07 + 12 | §7.6 + §12.7.1 |
| Includes, fragments, tooling include identity across layers, lockfile, cache, and security | 07 | §7.7 |
| Project host approval for host code, project plugins and their private copy, mounts and other files outside the project, host environment variables, secret references, and container settings; approval of forks | 07 + 10 + 19 | §7.9 + §9.3 + §21.4 |
| Include-entry failure paths and declaring-file attribution | 07 | §7.7.2 |
| Schema and generated-reference publication, build and environment input parity, encoded decoding-default metadata, indexed endpoint diagnostics, resolved `kind` encoding, and shared provider-free route listener derivation | 07 | §7.8 |
| Shared Landofile and SDK layer validation, `ValidationIssue` kinds (including `key-name` in global service defaults), open diagnostic reasons, env/build repairs, and the generated lint rule reference | 07 + 08 | §7.3.1 + §7.5 + §7.8 + §8.2.1 + §8.11.1 |
| Committed credential lint (`env.committed-secret-literal`), its git file-state port, public credential exclusions, and the docs-site root for remediation links | 03 + 07 | §3.7 + §7.8 |
| Bare Compose variable lint (`landofile.literal-shell-parameter`) at environment values and service name and path fields, source coordinates, and quoted whole-value repairs | 07 | §7.8 |
| Canonical authored key spelling, cross-service defaults, and unreleased spelling removals | 06 + 07 + 16 | §6.2 + §7.4–§7.6 + §7.8 + §18.1 |
| Editor naming gate and removed-spelling repairs | 07 + 13 | §7.8 + §13.2 |
| Authored HTTP route binding with route-declared listeners and TCP/UDP protocol conflicts, indexed provenance, incomplete endpoint facts, and no-realization coverage | 06 + 07 + 13 | §6.6 + §7.8 + §13.1 |
| Node runtime inference versus package-manager selection, offline launchers, BYO toolchains, and project-file validation headlines | 06 + 07 + 12 + 13 | §6.11.0 + §6.12.1 + §6.13.3 + §7.8 + §12.1 + §13.1 |
| Dependency environments: sharing, preparation, scheduling and cancellation, logs, storage and offline reuse, recipes, and scratch exclusion | 05 + 06 + 08 + 11 + 12 + 13 + 14 + 17 + 19 | §5.3 + §6.5.1 + §6.12.1 + §6.15 + §8.2 + §8.5 + §8.8.10 + §10.6 + §12.4 + §12.6 + §13.1 + §15.C + §15.E + §19.9 + §21.7 |
| Shared YAML reader policies, configurable size and depth limits, parse locations, and the Landofile serializer | 07 | §7.5 + §7.8.1 |
| Command kinds and namespaces | 08 | §8.1 |
| Top-level aliases, global and app `commandAliases`, collision errors, and `CommandAliasUnresolvedError` | 08 | §8.1.2 + §8.7 |
| Tooling tasks that lose a spelling (`built-in-command-id`, `built-in-alias`, `built-in-command-name`, `reserved-token`, `namespace-head`, `plugin-command-id`, `custom-alias`), `LANDO_TOOLING_SHADOWED` | 07 + 08 | §7.8 + §8.1.2 + §8.2.1 + §8.11.1 |
| Event data in host steps (`host-choice`), `LANDO_EVENT_*` variables | 07 + 08 | §7.9 + §8.2.1 + §8.5 + §8.5.7 |
| Event-step and tooling targets and command input a run would refuse (`unknown-service`, `unknown-task`, `unknown-command`, `disabled-task`, `refused-command`, `needs-yes`, `unknown-input`, `missing-input`, `input-type`, `input-option`, `raw-input`), `LANDO_EVENT_TARGET_INVALID` | 07 + 08 | §7.8 + §8.2.1 + §8.5.7 + §8.11.1 |
| Same-app wildcard route ties (`wildcard-tie`), `LANDO_ROUTE_WILDCARD_TIE` | 06 + 07 + 08 | §6.6 + §7.8 + §8.11.1 |
| Built-in command registry | 08 | §8.2 |
| Config verb inputs, supported flags, positional arguments, and duplicate selectors for `config`, `global:config`, and `app:config` | 08 | §8.2.1 + §8.2.2 |
| Config `set` from a file or stdin (`--value-file`), empty input, value-free receipts, and `describe` guidance | 08 | §8.2.1 |
| Checkout-only Landofile writes (`app:config set` and `unset` with `--local`), layer precedence, and Git warnings | 07 + 08 | §7.2 + §7.8 + §8.2.1 |
| App `set` and `unset` results: authored `changed` versus `effective` source, resets and absence, including dry runs and no-ops | 08 | §8.2.1 |
| Lint after an app config write, its filters, cap, and time limit, and the `LANDO_CONFIG_LINT_FINDINGS` warning | 07 + 08 | §7.7.5 + §8.2.1 + §8.11.1 |
| App and global config commands, write remediation for invalid key names and values, shell, Bun, open, and MCP commands | 08 | §8.2.1 + §8.2.6 |
| `LandoCommandSpec`, `ExecutableCommandFlagSpec.sensitive`/`ExecutableCommandArgSpec.sensitive`, command input, and command errors | 08 | §8.3 |
| Invocation directory (`RuntimeCwd`), relative host path arguments, and scoped host execution | 03 + 08 + 11 | §3.4 + §8.3 + §10.7 |
| Destructive policy, `CommandConfirmation`, destructive tooling tasks, and CLI-owned `--yes`/`-y` | 08 + 10 + 11 | §8.3.1 + §8.5.1 + §9.4 + §10.14 |
| Single native dispatch, help projection, unavailable rows, and internal/disabled visibility | 08 | §8.4.1 + §8.4.2 |
| Shell tab completion: `meta:completion`, the versioned `lando-completion` request and reply, first-Tab registration through `lando shellenv`, and what each place on the line offers | 08 + 11 + 12 | §8.4.3 + §10.8 + §12.2 |
| Structured tooling diagnostics, disclosure bounds, and tooling source provenance | 08 + 12 | §8.7 + §12.1 |
| Token ownership between the dispatcher and a command: command tails for exec/ssh/run, plugin commands, wrappers, and `bun`/`x`; declared tooling flags; short-option bundles; unknown-flag rejection | 08 | §8.3, §8.5 |
| Tooling schemas, named-first binding, boolean projection, sensitivity, retained input revisions, and live MCP catalog replacement | 08 | §8.5.1 |
| Tooling steps, expressions, events, and scripts | 08 | §8.5 |
| Service-contributed tooling precedence, Node manager collision diagnostics, and the PHP `composer` task | 06 + 08 | §6.11.3 + §8.4.2 + §8.5 |
| Bun Shell script metadata, positional policy, sparse named inputs, data-only environment, and disabled refusal | 08 | §8.5.9 |
| Automatic tooling metadata rebuild, failure reporting, and help recovery | 08 | §8.7 |
| Strict load failures versus per-task normalization errors, unavailable tasks, and `LANDO_TOOLING_INVALID` | 07 + 08 + 12 | §7.8 + §8.2.1 + §8.5 + §8.7 + §12.2 |
| Shared CLI cancellation tag, signal status, and cleanup failure preservation | 08 | §8.4.1 |
| `ToolingEngine` and compilation pipeline | 08 | §8.6 + §8.7 |
| Recipe catalog, sources, prompts, option choice constraints, compilation, and diagnostics | 08 | §8.8 + §8.8.3 + §8.8.5 + §8.8.6 + §8.8.14 + §8.8.15 |
| Live recipe options in initialized and converted apps, ordered overlays, fresh-init equivalence, and Lando 3 translation | 07 + 08 + 13 + 14 | §7.2 + §7.4.1 + §8.8.3 + §8.8.10 + §13.1 + §15.C |
| One-time recipe files and messages | 08 | §8.8.2 + §8.8.8 |
| Bundled recipe stacks, tasks, web servers, cron switching, and the `redis` option, including WordPress and Bedrock | 08 | §8.8.10 |
| Generated Landofiles, candidate validation, immutable review, and unattended init | 08 | §8.8.7 + §8.8.9 |
| Init sources, source auth, and hoster init | 08 | §8.8.13 |
| Nested-mount extension recipes and site sync (`drupal-contrib`, `wordpress-plugin`) | 08 | §8.8.10 + §8.8.17 + §8.8.18 |
| Ghost theme development, app-local sign-in mail, and the bundled `ghost-theme` starter | 08 + 21 | §8.8.10 + §23.9 |
| Drupal version table, per-major Drush and PHP policy, and recipe option parity | 08 | §8.8.16 |
| Renderer events, capability snapshots, first paint, task trees, keymaps, and query-free notifications | 08 | §8.9 |
| Color mode (`--color`, `LANDO_COLOR`, `color:`), host color opt-out (`NO_COLOR`, `TERM=dumb`) and force (`FORCE_COLOR`, `CLICOLOR_FORCE`) for narration, result decoration, help, hyperlinks, and container forwarding | 08 | §8.3 + §8.4.2 + §8.9 |
| `InteractionService`, prompt schemas (`PromptChoiceConstraint`), and interaction errors | 08 | §8.10 |
| Command completion, elected-primary and child-scope failure mapping (`mapFailures`/`mapStreamCause`), human remediation deduplication, result projection, machine envelopes, early-failure output format and stream, bounded output capture, streams, closed pipes, and shared stdio descriptors | 08 + 11 | §8.3 + §8.11 + §10.14 |
| `apps:list --prune` selection, `pruneFailures`, and partial-failure completion with a retained result | 05 + 08 | §5.5.2 + §8.2 + §8.11.1 |
| Output routing table, JSON frame-stream events, and dropped-event warnings | 08 | §8.11.3 |
| Command warnings: publication, identity, limits, renderer catch-up (including NDJSON report stderr painting), SDK fitting, and MCP call isolation | 03 + 08 + 11 | §11.1 + §8.9 + §8.11.1 + §10.14 |
| Warning-code catalog, first-party context, narration, and third-party fallback | 08 | §8.11.1 |
| History-plus-live event subscriptions (`subscribeWithHistory`) | 03 | §11.1 |
| Library entry points and runtime factory | 09 | §16.2 + §16.3 |
| Standard Schema and Standard JSON Schema input views | 07 + 09 | §7.8 + §16.2 |
| Library plugin/config policy and scope ownership | 09 | §16.4 + §16.6 |
| Programmatic CLI and testing APIs | 09 | §16.7 + §16.8 |
| Library compatibility and non-goals | 09 | §16.9 + §16.10 |
| Plugin identity, discovery, and manifest schema | 10 | §9.1 + §9.4 |
| Plugin contribution surfaces | 10 | §9.5 |
| Plugin install, loading, trust (`trustSource`, `trustScope`, `trustStatus`, `meta:plugin:remove --revoke-trust`), approval of project plugins and their private copy, Git commit pins, and source-preserving updates | 10 | §9.3 + §9.6 + §9.7 |
| Installed plugin command input projection (`plugin-command-inputs`): freshness, writers, and readers | 07 + 08 + 10 + 12 | §7.8 + §8.11.3 + §9.7 + §12.1 |
| `LandoPluginContext` capabilities, `PluginState` command service, and shared/exclusive plugin operation locks | 08 + 10 | §8.3 + §9.8 |
| Durable `lando` grants, scope-local `lando-session`, and 1Password references | 10 | §9.5.1 |
| Plugin authoring commands (`PluginLinkConflictError`, `PluginUnlinkNotLinkedError`) | 10 | §9.10 |
| Networking, same-provider routes, provider mismatch rejection, tunnels, and host ports | 11 | §10.1 + §10.2 |
| Host-only route withdrawal with `RouterService.removeRouteFiles` when forgetting engine records | 05 + 11 | §5.3.1 + §10.2.1 |
| Router setup on global start, restart, and rebuild, fallback notices, port occupancy, `RouterPortsExhausted` holder diagnostics (`RouterPortHolder`, `RouterPortFailure`), unresolved helper warnings, and `RouterService.portSelection` (`refusedBy`) | 11 + 18 | §10.2 + §10.2.3 + §20.6.5 |
| macOS loopback forwarder, LaunchAgent ownership, setup consent, doctor, and uninstall | 08 + 11 | §8 + §10.2.3 + §10.8 |
| `router.portHelper`: installation-only opt-out, owned helper removal, and doctor | 07 + 11 | §7.5 + §7.6 + §10.2.3 + §10.8 |
| `RouterWatcherError` classification and plain-text detail | 11 | §10.2.1 |
| In-network router listeners on published ports, HTTPS-upgrade companions, router port-pair rules, and app-network reconciliation when the router container changes | 07 + 11 | §7.5 + §10.2 |
| Manifest-only router selection, static global-service requirements, and plan-cache identity | 04 + 10 + 11 | §4.3 + §9.5 + §10.2 |
| Exact route-application acceptance, served-TLS proof, one-label default-domain certificates and proof hostnames, single-label HTTPS wildcard refusal, retained-route partition omission of uncoverable legacy HTTPS legs across selected stop/start/relaunch and global policy cleanup, router mutation lock, bounded convergence, warm-route reuse, and stopped-router withdrawal | 11 | §10.2.1 |
| Certificate authority, proxy trust, Effect HTTP client, strict content decoding, redirect target policy (`outboundRedirects.allowPrivateHosts`), request policy, and downloads | 11 | §10.3 |
| Trust store rows and kinds, shared browser NSS inventory and native read verdicts, write-only `certutil` and its conditional install, browser CA removal commands, and `TrustStoreChange.changed` | 11 | §10.3 + §10.8 |
| Recorded Linux browser CA removal at uninstall (`--purge --undo ca-mkcert:trust-browsers`) | 08 + 11 | §8.2 + §10.3 |
| Shared certificate-pair preparation, router leaf renewal, current-root checks, issuer repair, and watched certificate reload | 11 | §10.3 + §10.2.1 |
| `@lando/sdk/certificates` container leaf paths (`serviceLeafCertificatePaths`, `SERVICE_LEAF_CERTIFICATE_DIR`), direct and cloned `build.prepare` `LANDO_SERVICE_KEY` redaction scope | 03 + 06 + 11 | §3.7 + §6.8 + §10.3 |
| External-tool egress exception and browser authorization | 11 | §10.3.1 + §10.3.5 |
| SSH identity, identities, managed key, sidecar and host agent forwarding, applied sidecar readiness, gpg agent, relay reuse | 11 | §10.4 + §10.5.1 |
| Probe, healthcheck, and app-check contracts, including helper `probe-http`/`probe-tcp` argv and TCP follow-up execution | 06 + 11 | §6.7 + §10.5 |
| Endpoint-scoped URL scan defaults, explicit override precedence and global disable policy | 06 + 11 | §6.6 + §10.5.3 |
| `UrlScanner` (including `publishedOrigins`), `ScanFailureCause`, lifecycle `CheckResult`, masked check ids for `--only`, and `app:check` (`CheckAppResult`, `AppNotRunningError`, also returned by `profile:*`, and `CheckNotFoundError`) | 06 + 08 + 11 | §6 + §8.2.7 + §8.2.9 + §10.5.2 + §10.5.3 |
| `LANDO_URL_UNREACHABLE` context | 08 + 11 | §8.11.1 + §10.5.3 |
| File-sync engine and Mutagen implementation | 11 | §10.6 |
| Scope-aware accelerated-start journal, resume, whole-app stop/destroy from any phase, and selected-stop refusal | 11 + 05 | §10.6.3 + §5.3.1 |
| Series restore, restore without a container, and undo (`db:restore`, `--any-series`, `undoPrerequisite`, `SnapshotMetadata.capture`) | 11 | §10.7 + §10.11.2 |
| SQL dump paths, invocation directory, and relative `--from-path` selectors | 11 | §10.7 |
| Dump adjustments, collation replacement, SQL mode removal, and source database name removal (`database-name`): `dumpAdjustments`, `LANDO_DUMP_COLLATION_REPLACED`, `LANDO_DUMP_ADJUSTMENTS_STOPPED`, `SqlDumpIncompatibleError` | 11 | §10.7 |
| Setup and host integration | 11 | §10.8 |
| Doctor diagnostics and resilience, including `disablePlugins` matches and `plugin-catalog-truncated` | 11 | §10.9 |
| Doctor `host-dns` probe and dual-stack loopback acceptance | 11 | §10.9 |
| Host-proxy protocol and errors | 11 | §10.10 |
| In-container helper: static Go client, Lando-built toolchain, embedding, `probe-http` / `probe-tcp`, `exec-run` / `service-run` / `init-volume-roots` / scheduler role contracts | 02 + 05 + 06 + 11 + 15 | §2.1 + §5.3 + §5.5.2 + §6.7 + §10.10.2 + §17.3 |
| Host-proxy worker reuse, contract recreation, and selected restart and rebuild | 11 | §10.10.1 + §12.4 |
| `DataMover`, `prepareServiceTransfer`, endpoints, typed provider volume archives, role-aware host-file diagnostics, owner-keyed snapshot sidecars, handle-only mutations, and orphan GC | 11 | §10.11 |
| Remote source and dataset contracts | 11 | §10.12 |
| Effective remote selection, retained sync snapshots and ownership of variant and included remotes | 07 + 09 + 11 | §7.2 + §16.3 + §10.12 |
| Code sync, post-processing, remote setup, and vendor tools | 11 | §10.12.1 + §10.12.4 |
| Service tunnels, tethered sessions, and environment operations | 11 | §10.12.5 + §10.12.6 |
| Config datasets (private file pull, unreadable keys, explicit push keys) | 11 | §10.12.7 |
| Effective remote protection and target-bound approval | 11 | §10.12.8 |
| Browser authorization (loopback PKCE, device flow) | 11 | §10.3.5 |
| Scope-owned per-service environment overrides | 06 | §6.9 |
| `LANDO_PHPUNIT_ENV_SHADOWED` and `service.phpunit-env` | 06 + 07 + 08 | §6.15 + §7.8 + §8.11.1 |
| `LANDO_RAILS_DATABASE_CONFIG` and `service.rails-database` | 06 + 07 + 08 | §6.15 + §7.8 + §8.11.1 |
| `LANDO_FRAMEWORK_ENV_SHADOWED` and `service.framework-env` | 06 + 07 + 08 | §6.15 + §7.8 + §8.11.1 |
| Managed-file ownership, ledger, and errors | 11 | §10.13 |
| MCP service, catalog, transport, and errors | 11 | §10.14 |
| MCP session-scoped `lando://warning-codes` resource | 08 + 11 | §8.11.1 + §10.14 |
| MCP retained tooling refresh on list and call, `lando://diagnostics`, and authorization filtering | 11 | §10.14 |
| Cache catalog and encodings, including app-plan revisions and scratch desired-plan cache misses | 12 | §12.1 + §12.2 + §12.7 |
| `AppPlanBase`, `AppPlan`, `AppliedAppPlan`, `AnyAppPlan`, `appliedPlanRecord`, `CompiledEventStep`, and the no-authored-input payload gate | 05 + 12 + 13 | §5.3.1 + §5.5 + §5.5.2 + §12.1 + §12.7.1 + §13.2 |
| Atomic cache writes and persistent artifacts | 12 | §12.3 + §12.4 |
| Managed-file transaction journal and recovery | 12 | §12.4.1 |
| Durable resource-ownership manifest | 12 | §12.4.2 |
| Hot-path caches, compiled decoder targets, and offline-state policies | 12 | §12.5 + §12.6 |
| `StateStore`, `PluginState`, buckets, newer-version policy (`newer-version` reason, `onNewerVersion` discard opt-ins, record classes), kernel lock modes and waits, app/worker locks, consumers, and plugin access | 08 + 10 + 12 | §8.3 + §9.8 + §12.1 + §12.7 |
| Source store: layout, integrity, publication and leases, offline reuse, and `meta:sources:gc` | 12 | §12.8 |
| Test and contract-suite layers, including app-feature contract outcomes and synthetic plan fixtures | 13 | §13.1 |
| Schema, documentation, type, native-lock, and PR gates, including merge-gate job results and automatic reruns after runner loss | 13 | §13.2 + §13.3 + §13.4 |
| Distribution forms, CI matrix (including merge-queue Linux arm64 guide scenarios, app start on Windows x64, PHP extension builds, nightly e2e on both Linux architectures, and prepared-host acceptance), and release channels | 13 | §13.5 + §13.6 + §13.7 |
| Startup and TTY renderer process-exit overhead gates | 13 | §13.6 |
| Boundary gate policy | 13 | §13.8 |
| Provider-neutral vocabulary, forbidden dependencies, acceptance, glossary | 14 | §15 |
| Release pipeline, codegen ownership, and embedded assets | 15 | §17.1 + §17.3 |
| Paired Tomcat image/config maintenance, WP-CLI pin maintenance, Renovate-managed recipe and guide pins, offline catalog generation, stock freshness canary, and automation and main CI failure reporting | 15 | §17.2 |
| Signing, supply chain, self-update, and installation | 15 | §17.4–§17.7 |
| Install record, `meta:install`, executable ownership, shared replacement and `lando update --rollback`, the shellenv directory, and uninstall ownership | 08 + 11 + 12 + 15 | §8.2 + §10.8 + §12.4 + §17.6.2 + §17.7 |
| Uninstall exclusion and refusals: the in-use lock, `LandoInUseError`, and the `Uninstall*Error` classes in `@lando/sdk/errors` | 08 + 12 + 15 | §8.2 + §12.7 + §17.7 |
| Release workflow and shipping criteria | 15 | §17.8 + §17.9 |
| Unreleased endpoint/filter `kind` vocabulary, declaration wire form, applied/cache bumps, and authored spelling removals; unreleased provider applied-state contract changes for newer-format protection; `HealthcheckTargetUnsupportedError.probeRole`, `mapStreamCause`, `resolveRedactedObjectKey`, `collectSensitiveInputTokens`, `ExecutableCommandFlagSpec.sensitive`/`ExecutableCommandArgSpec.sensitive`, and retirement of the public `HealthcheckRunner` tag and test contract | 16 | §18.1 |
| Deprecation schema, service, event, and surface matrix | 16 | §18.2 + §18.5 |
| Deprecation presentation, removal, and gates | 16 | §18.6 + §18.8 |
| Executable-guide model, components, `<Fetch>` route tokens, scenario runtime, and display vs. execute bindings | 17 | §19.2 + §19.4 + §19.5 |
| Feature home guides, the home-guide map, guide drift, test placement, case files, and background scenario runs | 13 + 17 | §13.1 + §19.1 + §19.4 + §19.7 + §19.9 + §19.10 + §19.12 |
| Transcripts, shared scenario compiler, source maps, and binding diagnostics | 17 | §19.6 + §19.7 + §19.10 |
| Recipe scaffold README cells, skips, and single-mode library scenarios | 17 | §19.13 + §19.14 |
| Guide acceptance and tabbed variants | 17 | §19.15 + §19.16 |
| Reserved app names: shapes, and refusal at load, init, create, configuration writes, conversion, and lint | 07 + 08 + 18 + 19 + 21 | §7.4 + §8.8.16 + §20.2 + §21.2 + §23.16 |
| Global-app identity, Landofile, and plugin contributions | 18 | §20.2 + §20.3 + §20.4 |
| Global service, lifecycle, CLI, networking, and storage | 18 | §20.5 + §20.9 |
| `GlobalAppService.publishEngine` and `observePublishPorts`: provider readiness and owned versus running publications | 18 | §20.5 |
| Global restart/rebuild and router startup revalidation | 18 | §20.6.5 |
| Selected global stop and policy cleanup, retained-route republication with uncoverable legacy HTTPS leg omission, and its orphan fail-closed rule | 18 | §20.3.2 + §20.7 |
| Selected user-app start, stop, restart, and rebuild: admission order, file-sync preflight, retained-route partition and uncoverable legacy HTTPS leg omission, workers, and result fields | 06 + 05 + 11 | §6.15 + §5.3.1 + §10.6.3 |
| Global proxy realization, error family, and non-goals | 18 | §20.10 + §20.14 |
| Scratch identity, roots, sources, service, and applied-plan fallback at teardown | 19 | §21.2 + §21.5 |
| Scratch lifecycle, isolation, storage, and routes | 19 | §21.6 + §21.9 |
| Scratch isolation mode and targeted cwd bind independence; attached `--mount-cwd=<path>` value; removal of the bare form, `none`, the conflict error, and the override warning | 08 + 16 + 19 | §8.3 + §18.1 + §21.7 |
| Full fork copy content contract: pre-descent exclusion, link and hard-link identity, metadata, omitted special entries, and settled interruption | 19 | §21.4.1 |
| Scratch warnings: dropped escaping mounts and scope-close cleanup failure | 19 | §21.7 + §21.14 |
| Scratch CLI, registry, library mode, and errors | 19 | §21.10 + §21.14 |
| Scratch non-goals | 19 | §21.15 |
| Configuration-backed scratch and retained source provenance | 19 + 20 | §21.4.3 + §22.4 |
| Programmable execution purpose and public contracts | 20 | §22.1 + §22.2 |
| Borrowed and owned environment lifetime | 20 | §22.3 |
| Typed operations, stdin, and scoped process handles | 20 | §22.5 |
| Invocation-local admission and credential grants | 20 | §22.6 |
| Execution observations, results, and events | 20 | §22.7 |
| Private local artifact retention and fresh-runtime access | 20 | §22.8 |
| Effect composition and future integration boundary | 20 | §22.9 |
| Local-development UX/performance and execution acceptance | 20 | §22.10 + §22.12 |
| Approved private App origin design | [Trusted runtime composition](trusted-runtime-composition.md) | §22.12.2 |
| Execution tagged errors | 20 | §22.11 |
| Templates versus recipes, and the `@lando/scaffold` seam | 21 | §23.1 |
| `apps:create`, its initial files-only Git scope, `--add`, and the `meta:templates:*` commands (including native-CLI-only `meta:templates:trust`) | 08 + 09 + 11 + 21 | §8.2 + §10.14 + §16.7 + §23.2 |
| `SourceLocator` grammar, unknown template names, and the reviewed source index with `LANDO_TEMPLATE_INDEX_UNAVAILABLE` | 21 | §23.3 |
| Template manifest, questions, per-question flags, nested answer addresses, and secret answers | 21 | §23.4 + §23.5 |
| Suffix rendering, never-overwrite rule, and declared merges | 21 | §23.6 |
| Step kinds, the `command` step allowlist, and step environments | 21 | §23.7 + §23.8 |
| Template Lando part: wrapped recipe, fragments, and include edits | 21 | §23.9 |
| Applying a template to an existing project (`--add`): project root, destination, instance, publication, and approval | 21 | §23.2 + §23.9 + §23.10 + §23.11 + §23.12 |
| Template inheritance, nested templates, answer mappings, effective step IDs, requirements, and instances | 21 | §23.10 |
| Template consent, runnable digest, trust reasons, and `template-consents.json` receipts | 08 + 11 + 12 + 21 | §8.2 + §10.9 + §10.14 + §12.4 + §23.11 + §23.15 |
| Run lifecycle, staged creates, and failed steps | 21 | §23.12 |
| Template results (`CreateResult`, project-relative paths), lifecycle events, MCP tools, and completion telemetry | 03 + 11 + 21 | §3.5 + §10.14 + §23.13 |
| Template plugin contributions and persistence | 12 + 21 | §12.4 + §23.14 + §23.15 |
| Template tagged errors and non-goals | 21 | §23.16 + §23.17 |
| Service profiles (`profiles`, `--profile`, `LANDO_PROFILES`) and dependency-closure rules | 06 + 22 | §6.2.4 + §24.2 |
| `AgentProvider` plugin abstraction (`contributes.agentProviders`), Landofile `agent:`, sandbox synthesis, and `app:agent:*` commands | 04 + 07 + 08 + 10 + 22 | §4.2 + §7.4 + §8.2 + §9.5 + §24.3 |
| Container egress isolation (`egress`, `internalNetwork` fail-closed capability, `isolationNetwork`, router isolation aliasing, side-channel closures, widening confirmation) | 05 + 06 + 07 + 08 + 11 + 13 | §5.4 + §6.2.8 + §7.4 + §8.6 + §10.1 + §10.2 + §13.1 |
| Core `EgressProxy` (`egress: allowlist`, per-service worker, port-443 `CONNECT`, SSRF IP pinning, ephemeral egress CA, host-side `SecretStore` header injection, §7.9 approval, sandbox defaults) | 04 + 06 + 07 + 11 + 12 + 22 | §4.2 + §6.2.8 + §7.9 + §10.15 + §12.4 + §24.4 |
| Streamable HTTP MCP (`--transport http` with mandatory bearer auth and sandbox-bridged Unix socket, `Host`/`Origin` validation, restricted sandbox allowlist) | 08 + 11 + 22 | §8.2.6 + §10.14 + §24.5 |
| Private-by-default tunnels (`TunnelVisibility`, owning-identity auth, `Host` pinning, sensitive-target `--allow-public` guard) | 04 + 08 + 10 + 11 + 22 | §4.2 + §8.2 + §9.5 + §10.2.2 + §24.6 |
| Multi-store app checkpoints (`app:checkpoint:*`, `AppCheckpointInfo`, `SnapshotInfo`, snapshot sidecar v7, snapshot participants, missing-root recovery cleanup) over `DataMover` | 08 + 11 + 12 + 22 | §8.2 + §10.11.3 + §12.4 + §24.7 |
| Checkpoint event steps: host approval and destructive confirmation (`flags.yes`) | 07 + 08 + 11 | §7.9 + §8.5.2.1 + §10.11.3 |
| Checkpoint publication, cancellation during readiness, and saved `checkpointId` on `resume-failed` | 11 | §10.11.3 |
| Checkpoint admission, interrupted volume publication, and SQL version checks before suspension | 11 + 12 | §10.7 + §10.11.1 + §10.11.3 + §12.7.1 |
| Checkpoint SQLite file selection by covering mount, whole-volume refusal (`overlapping-stores`), and offline `restoreIssue` | 11 | §10.7.1 + §10.11.3 |
| Parallel git worktree environments (`app:worktree:*`, `runtime.worktrees`) | 08 + 09 + 11 + 12 + 22 | §8.2 + §10.11.3 + §12.4 + §12.7.2 + §16.3 + §24.8 |
| Worktree commands in Landofile events | 08 | [§8.5.2.1](./08-cli-and-tooling.md#8521-the-lando-step) |
| Workspaces (`apps:workspace:*`, `workspace:*`): local and SSH placement, resource budgets and per-container ceilings, live headroom, Git transfer, trust inheritance, and recovery | companion + 01 + 07 + 08 + 10 + 11 + 12 + 22 | [`workspaces.md`](./workspaces.md) + §1.3 + §7.9 + §8.1.2 + §8.2 + §8.3 + §8.5.2.1 + §9.4 + §10.14 + §12.4 + §12.7.2 + §24.8 |
| Pre-trusted verification browser (`cdp`/`bidi` endpoint), structured log queries, app-scoped `MailCaptureInspector` (`app:mail:*`), and `app:agent:setup` onboarding | 04 + 08 + 10 + 22 | §4.2 + §8.2 + §9.5 + §24.9–§24.11 |

---

## Plugin implementation plans

- [GitHub Actions plugin](./github-actions-plugin-plan.md): a planned integration, evaluated against the completed execution-foundation contracts (§22). Its offline `github-actions:list` and `github-actions:plan` slices ship in the bundled, lazy-loaded plugin and are MCP tools by default; execution and the remote runner are not shipped, a new spec part, or a release commitment.

---

## Conventions

- Cross-references use stable `§N` section numbers, not file numbers; section numbers are independent of part numbers.
- Schemas are named in the spec and published canonically from `@lando/sdk` and `@lando/core/schema` (§7.8), including `ServiceProjectUser` and `ServiceProcessUser` (§6.2.3).
- **MUST**, **MUST NOT**, **SHOULD**, and **MAY** carry RFC 2119 weight.
- Status words keep fixed meanings. **Stable** or **frozen** means a published shape is compatibility-governed (§18); building the runtime behind a stable contract needs no contract change. **Deferred** or **not yet implemented** means specified but not built: it is in scope whenever a task asks for it, built to the contract, with any missing design authored in the owning part first. Only §14.1 and the part-level non-goal sections put work out of scope. Release stages never change these meanings.

## Canonical Surface Governance

Public surfaces MUST have one canonical registry. Narrative sections may explain a surface, but they must not introduce commands, service tags, schemas, events, exports, recipe actions, or plugin contribution surfaces absent from the relevant canonical registry.

Canonical owners:

- Built-in commands, aliases, flags, args, bootstrap levels, completion policies, template-step eligibility, and command docs metadata: the `LandoCommandSpec` registry (§8.2, §8.3).
- Plugin command identity, aliases, listing metadata, and MCP eligibility: manifest command descriptors (§9.4); plugin command inputs and execution: the command module's `ExecutableCommandSpec` (§8.3, §9.7).
- Public schemas, event payload schemas, tagged errors, and plugin-facing contract metadata: the `@lando/sdk` schema, error, and event registries (§7.8, §13.2). A composition-only schema is exported and named in its owning part without a JSON Schema artifact; that rule lives in §7.8.
- Declarative terminal UI documents and helpers: `@lando/sdk/ui` owns the composition-only `UiDocument` / block schemas, ergonomic builders, `redactUiDocument`, `expandUiNextCommands`, `formatPlainUiDocument`, and `worstUiTone`, rendered through `Renderer.output.document` (§8.9, §4.2).
- Core service tags and public service exports: §3.4 plus `@lando/core/services` (§16.2).
- Secret and PII redaction: `@lando/sdk/secrets` owns the value layer, pattern-class catalog, `secrets`/`telemetry`/`transcript` profiles, and `[redacted]` sentinel, surfaced through `RedactionService` (§3.7, §3.4). This invariant is non-replaceable, has no `redactors:` plugin surface (§4.2), composes into every sensitive emitter, and is protected by the §13.4 boundary gate.
- Package entry points and public library exports: `package.json#exports` plus the API report gate (§2.7, §16.2, §13.4).
- Landofile literal expression encoding: `encodeExpressionLiteral` on `@lando/sdk/expressions` ([§7.3.1](./07-landofile-and-config.md#731-configuration-expressions)).
- Landofile value parse, inert `recipe` region, secret reference sites, and the authored-value decision: `parseLandofileValueEither` on `@lando/sdk/expressions`, `inertLandofilePath`, `SECRET_BINDING_SITES`, and `SECRET_LOWERED_COMMAND_SITES` on `@lando/sdk/landofile`, and `decideAuthoredValue`, `secretCommandBinding`, and the secret reference advice `unsupportedSecretReference` on `@lando/sdk/landofile/execution-sites` ([§7.3.1](./07-landofile-and-config.md#731-configuration-expressions)).
- Offline GitHub Actions alias diagnostics: [plugin plan, early offline inspection](./github-actions-plugin-plan.md#early-offline-inspection-1856).
- Offline GitHub Actions event planning (`github-actions:plan`, `planWorkflows` and their report schema): [plugin plan, offline plan slice](./github-actions-plugin-plan.md#offline-plan-slice-1777-plan-half-1767-1769-1765-1784).
- Workspaces commands, results, errors, peer protocol, and state: [Workspaces specification](./workspaces.md), a normative companion to §24.8, registered in §8.2 (`apps:workspace:*`, reserved `workspace:*` aliases). Its command table sets MCP eligibility (§10.14).
- Template step kinds and the `command` step allowlist: generated from command metadata (§23.7).
- Acceptance checklist items: stable ids mapped to tests and public surfaces (§15, §17.9).
- Deprecation notices: schema annotations, contract fields, manifest fields, or TSDoc tags per §18.5, merged by `DeprecationService` (§18.3) and published as `dist/schemas/deprecation-notice.json` (§18.2).
- Executable-guide vocabulary: prop schemas, `GuideFrontmatter`, `ScenarioProps`, `MatcherSchema`, `Transcript`/`TranscriptFrame`, `TabAxis`/`TabAxisValue`, `TabsProps`/`TabProps`, and redactions belong to `@lando/sdk/docs/components` and `@lando/sdk/docs/redactions` (§19.3, §19.6, §19.16). JSX/Astro runtime implementations and Starlight integration belong to `@lando/core/docs/components`; `ScenarioContext` belongs to `@lando/core/testing` (§19.4, §16.8).
- Programmable execution: schema-backed session options, policies, observations, process requests/results, artifact refs, errors, and opaque handles belong to `@lando/sdk/execution` and the canonical schema/error/event/service registries (§22.2, §22.11). `ExecutionSessionService` belongs to §3.4; the facade belongs to `@lando/core/execution` (§2.7, §16.2). Internal step/scheduler representations are not public. Implementation must add canonical exports and compatibility tests before advertising a planned surface as available.

Surface change checklist:

- Add or update the canonical registry entry first.
- Update generated docs, codegen inputs, and this topic lookup when the surface is user-visible.
- Add or update schema, API, command, event, and service drift gates in §13.4 when the change creates a new surface class.
- Add a library/API test for public exports and a CLI/e2e test for user-visible commands.
- Update the acceptance checklist when the surface affects release readiness.

When the spec changes, edit the relevant part directly and update this index. There is no re-split step.
