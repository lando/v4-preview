# Lando v4: Deprecation and Surface Evolution

> **Part 16 of 22** · [Index](./README.md)
> **Read next:** [17 Executable Guides and Scenarios](./17-executable-tutorials.md)

This part defines the single machine-readable deprecation contract for every public surface.

---

## 18. Deprecation and Surface Evolution

### 18.1 Principles

1. Every public surface MUST support a `DeprecationNotice`; ad hoc free-text deprecation is forbidden.
2. One notice model is expressed through schema annotations, contract fields, manifest fields, or paired TSDoc/runtime declarations.
3. A declaration MUST propagate to JSON Schema, generated docs, IDE metadata where applicable, runtime reporting, `deprecation-used`, telemetry eligibility, and `lando doctor`.
4. Aliases and canonical surfaces deprecate independently, but a non-deprecated alias MUST NOT point to a deprecated canonical surface.
5. User warnings deduplicate once per `(surfaceKind, surfaceId)` per process.
6. `removeIn` is release-enforced; due or overdue surfaces block publication.
7. Plugin deprecations use the same schema and propagation rules as core deprecations.
8. Telemetry consumption follows the normal Telemetry disablement and redaction rules (§4.2).

`AppPlacementError`, required `RuntimeProviderRegistry.appliedPlansFor`, `resolveAppliedPlan`, and `resolveTeardownEvidence` members (§5.3.1), and `GlobalAppService.providerId` (§20.5) are additive pre-release SDK contract changes. Registry implementations MUST supply the required members; consumers MUST preserve the declared placement-error channels, including scratch acquisition. These unreleased contract additions require public-surface fixture updates, not a deprecation cycle or compatibility adapters.

The required `DataMover.prepareServiceTransfer` member (§10.11.1) and its `ServiceTransferInput`, `ServiceTransferTarget`, and `PreparedServiceTransfer` types, and the `SqlDumpIncompatibleError` type (§10.7), are additive unreleased SDK contract changes. A host or test that supplies its own `DataMover` MUST implement the member. The change requires refreshed public-surface fixtures, with no adapter and no deprecation cycle.

Database version changes (§6.11, §6.15) change unreleased contracts in two groups. Required of implementers: a host or test that supplies its own `DataMover` MUST implement `upgradeVolume`, and `ServiceDataVersion.series.upgrade` gains the `ServiceDataMigration` object beside its two literals, which exhaustive consumers MUST handle. A `RuntimeProvider` implementer MUST accept an `ArtifactLookupSpec` instead of a reference string in `findArtifact` and return a `PulledArtifact` from it, and MUST accept `VolumeImportSpec`, which replaces `VolumeArchiveImportSpec`, in `importVolume`. `undoPrerequisite.command` of the restore result is optional, so a consumer MUST handle its absence. Additive: `ServiceDataMigrationError` in the activation error channels, `VolumeOperationError` details reason `migration-helper-running`, `ServiceDataVersionError.restorePoint` and `ServiceDataVersionError.cause`, `series.imageVersion` and `series.imageId`, `ArtifactPullSpec.readEnv`, the optional fields of `PulledArtifact`, which `pullArtifact` returns, the optional `volumeSubpath` capability, and the `fill` source of `importVolume`, which a provider without that capability refuses. The change requires refreshed public-surface fixtures and schema artifacts, with no adapter and no deprecation cycle.

Staging privacy failures change two unreleased error contracts. `FileIoReason` gains `not-private` (§10.11.1), an additive literal that exhaustive consumers MUST handle. Failing to allocate private SQLite helper scratch reports `DataTransferError` instead of `SqlRecoveryUnavailableError` (§10.7.1), so a consumer that matched the old tag for that failure MUST match the new one. The change requires refreshed schema artifacts, with no adapter and no deprecation cycle.

Newer-format state protection (§5.5.2, §12.7.1) changes unreleased contracts in two groups. Breaking for provider plugins: `RuntimeProviderContribution.appliedStateInventory` becomes required, the targeted `readAppliedPlanStrict` is added as required on the contribution and the registry, the optional `assertAppliedStateReadable` is removed, and every `AppliedStateInventory.unreadable` entry now requires a `reason`. Additive: `AppliedStateVersionError` and its place in the provider error channels, `StateStoreError` reason `newer-version` with `storedVersion` and `supportedVersion`, the `onNewerVersion` bucket policy, `InfoAppResult.appliedStateIssue`, `AppsListResult.pruneFailures`, optional `appliedStateIssues` on global consumer impact and `GlobalConsumerProtectionError`, and the widened `ManagedFileTransactionError.cause`, which also accepts a `StateStoreError`. These changes require refreshed public-surface fixtures and schema artifacts, with no adapter and no deprecation cycle. Detection reads only the existing stamp, so the applied-state format version does not change.

The desired plan separates applied state from invocation-time intent (§5.5): `AppPlan.events` becomes required, `AppPlanBase` names the shared topology, `AppliedAppPlan` records realization without hooks, `AnyAppPlan` spans both at boundaries that carry either, and `appliedPlanRecord` is the one desired-to-applied projection. The change updates public-surface fixtures and schema artifacts and invalidates the desired-plan app-plan cache (schema version 82) and the scratch desired-plan envelope (version 7); the applied-state wire format keeps version 20, because a record never carried hooks and every existing record still decodes.

The optional `LandofileEventStepFailedError.cause` is an additive unreleased diagnostic field. It carries a redacted tagged cause subject to the refusal disclosure limits (§8.7). It does not change event control flow or the applied-state format.

`encodeExpressionLiteral` (§7.3.1) is an additive pre-release surface.

One settled app name (§7.4) changes unreleased contracts. Additive: `AppIdCollisionError` in the start, restart, rebuild, and storage-reset error channels, the `NamedLandofile` schema, `asciiAppSlug`, and the `LANDO_APP_FOLDER_RENAMED` warning code. Breaking for plugins and hosts: `appName` is required in the service-feature and service-type contexts, a loaded Landofile's `document.name` and `AppConfigResult.app` are always present, `AppIdReservedError.suggested` is required, and `normalizeAppSlug` takes the absolute app root. The change requires refreshed public-surface fixtures and schema artifacts, with no adapter and no deprecation cycle.

Recognizing `${{ … }}` as literal text in value templates (§7.3.1) is an additive pre-release authoring change. Existing valid escapes and whole-file interpolation retain their behavior without a migration or deprecation.

Offline GitHub Actions inspection replaces the unreleased `yaml-alias` diagnostic with `yaml-alias-key`, `yaml-alias-unresolved`, `yaml-alias-cycle`, and `yaml-expansion-limit`, without a compatibility alias or deprecation cycle.

`ListenerAuthority`, `ServicePlan.listenerAuthority`, and `ServiceFeatureContext.setListenerAuthority` replace the unreleased `startupFailureHint` and `setStartupFailureHint` contracts. The replacement requires updated public-surface fixtures, regenerated schema artifacts, and app-plan cache invalidation, not a deprecation cycle or compatibility adapter. Historical applied plans remain readable for observation and teardown without reconstructing authority.

The unreleased `ToolingVarDefault` and `ToolingVarPrompt` schemas are removed without aliases or a deprecation cycle: a literal var replaces `{ default }`, and a declared flag or arg, or a `vars.<name>.sh` command, replaces `{ prompt }` (§8.5.3). The removal updates the public-surface fixture and schema artifacts.

`DataStoreOwnershipIntent` becomes a union discriminated by `owner` (§6.5.2). Plugins that passed `{ seededOwners }` add `owner: "planned-user"`, without an alias or a deprecation cycle. Recorded service-feature data trees without `owner` read as `planned-user`. Fresh-volume root ownership (`VolumeRootInitialization`: `each-writer` and `user`, with explicit or effective container identity) moves from image build steps to `VolumeMountPlan.initialization` executed by the provider on proven fresh volumes (§5.5.2, §6.2.3, §6.5.2), updating applied-state to v21, desired-plan app-plan cache to v88, and `volume-initialization` receipts to v2 (v1 receipts migrate with `root` omitted so existing volumes are never re-owned). This changes neither existing volume names nor ownership on disk.

The unreleased `SnapshotAmbiguousError` is removed without an alias or a deprecation cycle: a reused snapshot label resolves to the newest match (§10.11). The removal updates the public-surface fixture.

The unreleased `UrlScanner.detectCollisions`, `PortCollision`, and `PortCollisionError` are removed without an alias or a deprecation cycle, and `UrlScanner.scan` requires `options.urls`: the scanner probes the URLs it is given (§10.5.3). The removal updates the public-surface fixture.

The unreleased structured diagnostic coordinates replace `RouteInputError.key` with `path` and `otherPath` (§6.6), `DataTreeOwnershipCapabilityError.option` with the array `path` (§6.12), and the single `RecipeSourceCompileError.path` with a non-empty `issues` list of `ValidationIssue` values whose paths are authored segment arrays (§8.8). Regenerate schema artifacts; do not add aliases, adapters, or a deprecation cycle. `LandofileWriteValidationError.path` continues to carry the raw selector string (§8.11.1).

Endpoint and route-filter discriminators use `kind` on authored input, plans, and applied state (`EndpointPlan.kind`, `RouteFilter.kind`, `RouteFilterKind`). The unreleased spellings have no live aliases or deprecation cycle. Plugin `declareEndpoints` returns `EndpointDeclaration.Encoded` values; only plugin HTTP(S) objects accept authored `scan` (§6.11.0). The endpoint shorthand alias grammar does not narrow object names (§6.6). Applied-state v7 migrates to the v8 shape on read. See §5.5.2 for current reader versions and later migrations. The executable app-plan and scratch plan caches MUST reject older frames (§12.1).

The unreleased scratch isolation surface is corrected without live aliases, a deprecation cycle, or a persisted migration (§21.7). On the command, bare `--mount-cwd` and `--isolate=none` are removed: `--mount-cwd=<path>` is an attached-value option that adds one bind, and `--isolate=cwd` is the only way to share app-relative mounts. In the SDK, `ScratchAcquireInput.mountCwd`, `ScratchMountCwd`, and `ScratchAcquireIsolationMode` are replaced by the independent optional fields `isolate` and `cwdMountTarget`, and `ScratchIsolationConflictError` and the warning code `LANDO_SCRATCH_CWD_OVERRIDES_FULL` are removed. This supersedes the earlier direction of issue #2788, which gave the bare flag an isolation meaning and warned on the resulting downgrade; that surface never shipped in a release, so nothing reads the old spellings and no registry record stores them: the registry has only ever recorded the resolved mode. The removal updates the public-surface fixture, the warning-code catalog, and the generated command reference, and drops the compatibility exception that introduced the warning.

These unreleased authored spellings are removed without a deprecation cycle or a compatibility decoder (§6.2, §7.8):

- Service `workingDirectory`, `envFile`, `dependsOn` become `working_dir`, `env_file`, `depends_on`. Replace dependency-object lists with a list of names or a condition map. Long-form Compose ports use `host_ip` and `app_protocol`, not `hostIp` and `appProtocol`; volumes use `read_only`, `bind.create_host_path`, and `volume.subpath`, not `readOnly`, `bind.createHostPath`, or flat `subpath`. These removals do not rename plan, endpoint, or Lando-owned mount fields. Author `build.dockerfile_inline`; `dockerfileInline` remains the decoded field (§6.3).
- Move Landofile top-level `env_file` into `serviceDefaults.env_file`; replace global `appEnv` and `appLabels` with `serviceDefaults.environment` and `serviceDefaults.labels`, and replace `LANDO_APP_ENV` and `LANDO_APP_LABELS` with `LANDO_SERVICE_DEFAULTS_ENVIRONMENT` and `LANDO_SERVICE_DEFAULTS_LABELS` (§7.4–§7.6).
- The string form of `recipe`, as in `recipe: lamp`, becomes the mapping with `id` and `options` (§8.8). It counts as Lando 3 evidence (§7.4.1).
- PHP `db_client` becomes `dbClient`. In global and service scanner settings, `timeout` becomes `timeoutMs`, without changing `checks.timeout`. Lando healthcheck/readiness `startInterval` becomes numeric `startIntervalSeconds`; Compose `start_interval` retains its duration spelling (§6.7, §10.5).
- Global `defaultProviderId`, `defaultRouterService`, and `renderer` become `defaultProvider`, `defaultRouter`, and `defaultRenderer`. `allowLoadOutsideRoot` becomes `landofileLoad.allowOutsideRoot`. `loadMaxFileBytes`, `loadMaxFilesPerExpression`, `loadMaxRecursionDepth`, and `events.deliveryQueueCapacity` are removed with no replacement: those limits are fixed (§7.5).
- In global config and the Landofile, `sshAgent.sidecar: true` and `false` become `sshAgent.mode: managed` and `host`, and `commandAliases.disabled` becomes `commandAliases.excludes`. The Landofile boolean `agentEnv` becomes `agentEnv: { enabled?, deny? }` (§6.9.1). `AgentEnvPatternError` is removed; schema validation reports the entry.
- Global `network.ca`, `network.proxy`, and `network.redirects` become `tls.ca`, `outboundProxy`, and `outboundRedirects`; their `injectIntoServices` flags become `serviceDefaults.tls.ca.inherit` and `serviceDefaults.outboundProxy.inherit`; `LANDO_NETWORK_CA_CERTS`, `LANDO_NETWORK_CA_INJECT_INTO_SERVICES`, and `LANDO_NETWORK_PROXY_INJECT_INTO_SERVICES` become `LANDO_TLS_CA_CERTS`, `LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT`, and `LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT` (§7.5, §10.3). Service `certs` becomes `tls.cert`, whose custom form is `{ file, key }`; service `security.ca` and its `cas`, `certificate-authority`, and `certificate-authorities` spellings become the list `tls.ca.certs`; `security.inheritNetworkCa` and `security.inheritNetworkProxy` become `tls.ca.inherit` and `outboundProxy.inherit` (§6.8).
- Global `proxy.defaultDomain` and the expression scope `proxy` become `router.defaultDomain` and `router`. Landofile top-level `proxy` moves to `services.<name>.routes`, and a Landofile `router` no longer accepts `bindAddress`, `defaultDomain`, or `portHelper`, which only global config sets (§6.6, §7.5).
- Landofile `include` and `toolingIncludes` become `includes` entries with `kind: compose` and `kind: tooling` (§7.7).
- Service `config` becomes `configFiles` (§6.2). The event and `hostEvents` step key `command` becomes `lando` (§8.5.2.1, §8.5.7).
- Landofile `runtime`, `services.*.api`, and top-level `version` are removed; the `lando` range is the only version marker. Compose `version` stays accepted, and ignored, in a `kind: compose` file (§7.4).
- SDK contracts follow the keys: `TlsConfig`, `OutboundProxyConfig`, and `OutboundRedirectsConfig` replace the `Network*Config` schemas, and `ServiceTlsCert` and `TrustedCaCert` replace `CertsInput` and `CaInput`. `SshAgentUnavailableError.mode` is `managed` or `host`. `COMPOSE_DEPRECATED_TOP_LEVEL_KEYS` is removed.

The unreleased `HealthcheckTargetUnsupportedError.role` field is renamed to required `probeRole` without a compatibility alias or deprecation cycle so it stays distinct from `AdditionalErrorJson.role` (§6.7), and `mapStreamCause`, `resolveRedactedObjectKey`, `collectSensitiveInputTokens`, and `ExecutableCommandFlagSpec.sensitive`/`ExecutableCommandArgSpec.sensitive` are additive pre-release SDK contracts (§3.7, §5.7, §8.3). The unused public `HealthcheckRunner` service tag and its test contract are removed without a compatibility shim; healthcheck execution remains engine-owned (§10.5.1). These updates refresh public-surface fixtures and schema artifacts.

`ServicePlan.processUser` is required (§6.2.3). Applied state advances to v22 and projects the historical create user when reading either older layout (§5.5.2). The desired app-plan cache advances to version 91 after the authored-process project-user default changed, and the scratch plan envelope to version 9.

These unreleased provider contracts change without a compatibility path (§5.3, §5.4, §6.4.1): `ProviderCapabilities.copyMounts` is removed, `secretFiles` is added, `secrets` leaves `ComposeServiceFieldKey` and `ComposeProjectFieldKey`, `readContainerSecrets` replaces `readAppEnvironment`, and `previewApply`, `findArtifact`, `ApplyOptions.resolveSecretFiles`, and `ArtifactBuildRequest.secrets` are added. `findArtifact` is required. The service `ContainerHelperAssets` gains the required member `locate` (§3.4).

Plugin install, remove, and link operations refine unreleased contracts without aliases or a deprecation cycle (§8.2.4, §9.6, §9.10). `@lando/sdk/errors` adds `PluginOperationError` and promotes `PluginLinkConflictError` and `PluginUnlinkNotLinkedError`. `PluginAddResult` replaces `trusted` and `"session"` trust with `trustSource` (`flag`, `persistent`, `prompt`) and `trustScope` (`persistent`, `install-only`); `PluginRemoveResult` adds `trustStatus` (`none`, `retained`, `revoked`); `meta:plugin:remove` adds `--revoke-trust`; and the unused `--force` flag is removed from `meta:plugin:add`. These updates refresh public-surface fixtures, schema artifacts, and the generated command reference.

### 18.2 The `DeprecationNotice` schema

`DeprecationNotice` is an Effect Schema in `@lando/sdk`, re-exported by `@lando/core/schema`, and published through the §13.2 artifact set.

| Field | Contract |
|---|---|
| `since` | Required semver that introduced the deprecation. |
| `removeIn` | Optional scheduled removal semver; MUST be strictly later than `since`. |
| `severity` | `info`, `warn`, or `error`; defaults to `warn`. |
| `replacement` | Optional canonical replacement id. |
| `note` | Required actionable user-facing sentence. |
| `docsUrl` | Optional migration or deprecation documentation URL. |
| `ticket` | Optional internal tracking reference, exposed only in verbose diagnostic/reporting surfaces. |

Structural identity for deduplication uses `since`, `removeIn`, and `note`. The schema MUST round-trip without loss and generate `dist/schemas/deprecation-notice.json`.

### 18.3 The `DeprecationService`

`DeprecationService` records use, exposes process summaries, performs `(kind, id)` lookup, and registers notices from core registries, plugin manifests, and schema annotations. `DeprecationUse` carries `kind`, `id`, `notice`, optional `callsite`, `app`, and `plugin`, plus `timestamp`.

The surface-kind vocabulary includes command, flag, arg, tooling task, recipe, recipe prompt, Landofile key, config key, env override, schema, schema field, event, event field, render event, service type, service feature, route filter, provider extension, manifest field, manifest contribution, plugin, public export, and tagged error.

Hot-path rules:

- The service is available at bootstrap level `minimal`; the full registry is populated at `plugins`.
- Repeated `use` calls MUST short-circuit warning/event emission after the first `(kind, id)` while retaining a count.
- `lookup` MUST use a prebuilt keyed index.
- Registration happens only during registry construction and MUST NOT run on a command hot path.
- Deprecation reporting uses late subscriber priority and MUST NOT delay the triggering operation.

`info` and `warn` record and emit without failing. `error` fails use with `DeprecatedSurfaceError`. A contradictory non-deprecated alias fails registration with `DeprecationContradictionError`.

### 18.4 The `deprecation-used` lifecycle event

Every first recorded runtime use publishes typed `deprecation-used` with the `DeprecationUse` payload after recording and before further surface behavior. Registration alone MUST NOT publish it.

Subscribers SHOULD use the late priority band. Subscriber failure is logged and MUST NOT abort deprecation reporting. The renderer owns once-per-process presentation; Telemetry consumes through its standard service rather than direct plugin subscriptions.

### 18.5 Surface deprecation matrix

| Surface kind | Canonical owner | Declaration mechanism |
|---|---|---|
| Built-in command | `LandoCommandSpec` | `deprecated` contract field |
| Plugin command | Manifest command descriptor `deprecated` | Manifest field |
| Top-level alias | `LandoCommandSpec.topLevelAlias` or plugin descriptor `topLevelAlias` | Alias-scoped notice |
| Namespaced alias | `LandoCommandSpec.aliases[]` or plugin descriptor `aliases[]` | Per-alias notice |
| Command flag | `ExecutableCommandFlagSpec` | `deprecated` contract field |
| Command arg | `ExecutableCommandArgSpec` | `deprecated` contract field |
| Tooling task | Tooling schema | Task `deprecated` field |
| Tooling flag/arg | Tooling schema | Flag/arg `deprecated` field |
| Recipe | `recipe.yml` | Root `deprecated` field |
| Recipe prompt | Recipe prompts | Prompt `deprecated` field |
| Landofile key | Landofile schema | Schema annotation |
| Compose-subset key | Landofile schema | Schema annotation |
| Global config key | Global config schema | Schema annotation |
| Env-var override | Env-override schema | Schema annotation |
| `@lando/sdk` schema | Public schema registry | Whole-schema annotation |
| Schema field | Public schema registry | Field annotation |
| Lifecycle event | Event registry | Tagged-schema annotation |
| Event payload field | Event registry | Field annotation |
| Render event | Renderer event registry | Schema annotation |
| Service type | `ServiceType` registry | `deprecated` contract field |
| Service feature | `ServiceFeature` registry | `deprecated` contract field |
| Route filter | `RouteFilter` registry | `deprecated` contract field |
| Provider extension | Provider-extension schema | Schema annotation |
| Plugin manifest field | Plugin manifest schema | Schema annotation |
| Plugin contribution entry | `contributes.<surface>[]` | Manifest `deprecated` field |
| Whole plugin | Plugin manifest root | Manifest `deprecated` field |
| Public TS export | `package.json#exports` surface | TSDoc `@deprecated` plus `markDeprecated` runtime declaration |
| Tagged error class | `@lando/sdk` error registry | TSDoc plus class deprecation metadata |
| Acceptance checklist item | §15.C and §17.9 | Checklist annotation plus adjacent notice |

Registry precedence is schema annotations, then built-in contracts, then loaded plugin manifests. Multiple valid declarations for the same surface are merged. Registry construction MUST use cached registration data and MUST NOT scan on the tooling hot path.

JSON Schema output MUST emit `deprecated: true` and full `x-deprecation` data; draft-07 compatibility MAY prefix the description. Generated docs MUST render from the same registry so runtime and documentation cannot disagree.

### 18.6 Renderer behavior

The renderer emits one warning per `(kind, id)` per process. The warning names the surface, `since`, `removeIn` when present, the actionable note, and optional replacement and docs URL, rendered by the one SDK notice formatter (`formatDeprecationNotice`) that generated docs also use. Repeated uses increment service counts without another warning. `info` notices MAY be summarized once at command completion; warn/error notices are not repeated in the summary. The once-per-process allowance is managed by `DeprecationService.claimWarning(kind, id)` on the service instance, which is atomic and returns `true` on the first claim; the CLI builds one runtime per process, and a host that retains one runtime across invocations shares the allowance. Suppressed output MUST NOT call `claimWarning`, so its allowance is preserved for the next non-suppressed run. Invocation-local use records (first use per `(kind, id)`, no count) are captured by the fiber-scoped `DeprecationRecorder` reference; counts for human display come from that recorder's invocation-local summary.

`--no-deprecation-warnings` and `LANDO_DEPRECATION_WARNINGS=0` suppress every human renderer line, the `info` summary included, and a suppressed line does not spend that surface's allowance. They MUST NOT suppress recording, `deprecation-used`, telemetry, structured JSON stderr events, the result envelope's `deprecations` records, or `lando doctor --deprecations`. Machine envelopes and terminal result frames, CLI and MCP alike, carry the invocation's recorded uses in `deprecations`: one entry per `(kind, id)` pair used during the invocation, without the use count. The boundary writes this from the invocation-scoped recorder regardless of suppression. Diagnostic/config reporting ignores suppression. Deprecations are post-paint and MUST NOT block §8.9.1 first paint.

### 18.7 Removal policy and release-time gates

The schema enforces structure and `removeIn` strictly later than `since` for every author in the author's own version space. Lando-owned surfaces follow the policy below; the release gate enforces its version and removal scheduling rules:

- `since` is REQUIRED and MUST name a released or pending semver.
- `removeIn` is REQUIRED once a notice is older than 12 months.
- `removeIn` MUST be a future major or minor version with patch `0`; patch removals are forbidden.
- `severity` defaults to `warn`. `info` is advisory. `error` is reserved for the final release before removal and requires at least one prior minor cycle at `warn`.

`scripts/check-deprecations.ts` runs after codegen in §17.1 and through PR lint. If `removeIn` equals the release and the surface remains registered, release fails with `DeprecationStaleError`. If `removeIn` is earlier than the release, release fails with `DeprecationOverdueError`. A Lando-owned notice without `removeIn` older than 12 months MUST fail the gate. Removing a surface MUST also remove its notice.

Adding a deprecation requires a canonical registry declaration, a test that triggers it, and migration docs when the change is non-trivial. Removing one requires deleting the surface and notice together, updating tests and generated artifacts, and recording the removal in the relevant changelog.

### 18.8 Test gates

- Schema tests cover `DeprecationNotice`, `DeprecationUse`, and `deprecation-used` round trips and semver/severity constraints.
- Effect tests cover registration, lookup, summary, failure policy, and per-process deduplication.
- CLI tests prove once-only warnings and suppression without loss of recording or events.
- Library tests prove embedding hosts receive typed events and may choose their own presentation policy (§16.6).
- Schema/docs tests prove every annotation produces valid `x-deprecation` data and generated callouts.
- Lint MUST pair public TSDoc `@deprecated` exports with `markDeprecated` and validate removal policy.
- The release gate fails closed on stale or overdue notices.
- Acceptance coverage MUST exercise every matrix surface kind, doctor reporting, suppression semantics, and stale-notice rejection (§15.C).
