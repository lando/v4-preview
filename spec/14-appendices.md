# Lando v4: Appendices

> **Part 14 of 22** · [Index](./README.md)
> **Read next:** [15 Binary Build and Release Engineering](./15-binary-build-and-release.md)

This part is reference material, not workflow. Keep it open while reading the other parts.

---

## 15. Appendices

### A. Provider-neutral language

| Avoid in core | Use in core |
|---|---|
| Docker engine | Runtime provider |
| Container | Service instance |
| Image | Artifact, except in container-provider docs |
| Compose cache | App plan cache |
| Docker network | Network plan or provider network |
| Docker volume | Data store or storage plan |
| Exposed port | Endpoint |
| Traefik middleware | Route filter |
| Docker labels | Provider metadata |
| Dockerfile | Build specification (`ArtifactBuildSpec`) in core plans; `Dockerfile` in Compose authoring and container-provider docs |
| Mutagen | File-sync engine; use the product name only in `@lando/file-sync-mutagen` docs and §10.6.2 |
| Mutagen session | File-sync session |
| Mutagen daemon | File-sync daemon; §10.6.2 alone uses “Mutagen daemon” canonically |

### B. Forbidden core dependencies

Core MUST NOT contain, in source or `package.json` dependencies:

- Direct Docker, Podman, provider-SDK, or provider-CLI imports or shellouts, including `docker`, `podman`, and `kubectl`.
- Hard-coded provider sockets, application paths, troubleshooting commands, or provider-native plan files as source of truth.
- Proxy-implementation labels or dynamic configuration files.
- Lando 3 service parser, builder, or inheritance logic.
- `dockerode`, `dockerfile-generator`, `mkcert`, `pacote`, `yargs`, `inquirer`, `listr2`, `chalk`, `lodash`, or `axios`.

### C. Source-derived acceptance checklist

The implementation must satisfy every item below; binary-shipping criteria remain in §17.9. Which items are met at a given point in time is tracked in `ROADMAP.md`, not here.

- Landofile discovery works from subdirectories; the fixed six-layer merge works; `load()` and `import()` decode YAML, JSON, TOML, text, and binary; expressions resolve across Landofiles, includes, global config, events, and tooling without implicit shell execution (§7.3, §7.7).
- Canonical namespaced commands and configured top-level aliases both resolve. Global `commandAliases.excludes`/`custom` require no rebuild; app-local custom aliases override built-in, plugin, or global aliases only in that app while canonical ids remain callable.
- An event can run a canonical command with a `lando:` step between shell steps; tooling tasks do not accept one. Literal and resolved flags/args/raw inputs validate against the target's command declaration (`LandoCommandSpec` for built-ins, `ExecutableCommandSpec` for plugin commands) or raise `CommandInputValidationError`; direct and indirect cycles raise `ToolingCommandCycleError`; effective bootstrap is the reachable maximum and is cached.
- Tooling defaults to `app:` and may request `topLevelAlias`; plugin namespaces must match id prefixes; all alias collisions fail with remediation.
- Config translators detect external sources, preview fragments, and write only after validation. `app:cache:refresh` rebuilds app plan, tooling graph, and command index without starting services; dispatch and help run the same rebuild automatically whenever the index is not fresh, except for a token that resolves to a built-in, which never rebuilds (§8.7).
- `lando app config` edits the user Landofile with schema validation; `lando config` edits `<userConfRoot>/config.yml` with schema validation.
- `lando apps:init --recipe <id>` is deterministic between interactive defaults and `--no-interactive --answers`; every canonical scaffold validates. For every bundled recipe, editing persisted options and starting or restarting yields the configuration of a fresh init with those answers (§8.8.10). Converted Lando 3 apps also follow their recipe options, with converted settings layered on top (§7.4.1).
- `includes:` supports local, git, and npm fragments, precedence merge, and `.lando.lock.yml` refs/checksums; warm `app:includes:verify` is offline.
- The canonical service catalog covers PHP, Node, Python, Ruby, Go, nginx, apache, MariaDB, MySQL, PostgreSQL, Redis, Memcached, Valkey, Solr, Elasticsearch, OpenSearch, Meilisearch, Mailpit, Mailhog, XHGui, RabbitMQ, MinIO, LocalStack, static, and `compose` passthrough. Every catalog Node type (`node` and each explicit version) with a supported Yarn or pnpm declaration selects the exact manager from `packageManager` or `devEngines.packageManager`. Only an image build miss acquires its verified npm source on the host. A warm source cache supports an offline build, and the resulting manager runs offline for any service user. An explicit type's Node version stays in control; a different image or replacement Compose build owns its toolchain. Catalog-owned Node services share npm and pnpm downloads across apps through one cache volume unless `packageCache: false`. Database credentials are authored only under `creds`, with every member optional; database services, Redis, and phpMyAdmin claim the members they read, while every other type rejects `creds`.
- `app:info` supports service/path filtering, deep, JSON, and table output; `apps:list --all` works outside apps; `app:logs --service` streams one service; restart, stop, and poweroff scopes differ correctly; service-less apps do not crash service-independent commands.
- Tooling supports Taskfile-style `cmds`, `deps`, `vars`, `env`, `dotenv`, `sources`, `generates`, `status`, `preconditions`, `run`, `internal`, `aliases`, `includes` with `kind: tooling`, subdirectory cwd mapping, dynamic service selection, expressions, pass-through args, and host execution through `ShellRunner`.
- Lazy replaceable `ShellRunner` and `ProcessRunner` both ship. The host `ToolingEngine` preserves Bun Shell pipelines and built-ins cross-platform, runs list commands as exact argv through `ProcessRunner`, and refuses the POSIX forms Bun Shell would misread (§3.4); host `vars.sh` escapes interpolation, redacts secrets, and rejects raw values.
- `.lando/scripts/<name>.bun.sh` auto-registers validated `app:` commands, with Landofile tooling winning conflicts. `app:shell` provides host or service REPL behavior and raises `ShellRequiresTtyError` without a TTY.
- Host readiness strings use Bun Shell through `ShellRunner`; argv uses exact `ProcessRunner` execution. Both run as CLI-current-identity at app-root cwd, not in a provider VM or sandbox. Host plus container user, listener `EndpointRef`, or no own authored/composed command raises `HealthcheckTargetUnsupportedError` before mutation; type commands/users/listeners cannot be inherited. Native health rejects host targets and any explicit user with move-to-readiness remediation, including disabled-object metadata; `target: service` is a no-op. Public initialization reports execution or integrity failure as `RecipeInitPostInitError`, retaining the scaffold and failed-action context (§8.8.8).
- Native `healthcheck` and lifecycle `readiness` accept independent false/string/argv/object policies. Omitted readiness preserves contributed defaults (including stronger MongoDB readiness), otherwise falls back to native health. Readiness false blocks fallback without disabling process/completion supervision or relaxing healthy dependency validation; native false disables only native/image health. Service probe user and host execution never change main-process identity or native policy. Execution `target` lowers to `executionTarget`, separate from persisted listener `target: EndpointRef`, called `listener` in inspection. Fixtures MUST NOT wait on app routes or dependents behind their gate.
- Engine-owned per-apply `executeReadinessAttempt` handles both service and host attempts; providers retain resource/start-graph ownership. Direct apply without the delegate rejects host readiness before mutation. Private SDK capture suppresses process/shell execution events, terminal streaming, and ambient sinks, preserves stdin/exit semantics, rejects inherited output before spawn, and enforces 1 MiB per channel with tagged overflow failure and child termination/reaping. Capture is not command confidentiality: redacted lifecycle plan metadata may include authored commands, and bounded redacted stderr/command context may appear in failure and timeout evidence (§10.5.1). Registered sensitive values remain redacted, info policy projection omits raw command text, and overflow exposes no raw captured cause. Cancellation terminates/reaps the real child and propagates interruption without retry. Full scheduler extraction remains deferred.
- Info performs no probes, extra inspection calls, or durable writes. Readiness states are disabled/not-configured/not-observed and sources authored/contributed/healthcheck/unknown/none, with safe target/userSource/listener/timing/command-presence/configuration-pointer metadata only. Native health is observed healthy/starting/unhealthy, explicit none is not-monitored, and absent evidence is neutral unknown, as is any inspected state on a provider whose `serviceHealth` is `none`. On the Lando-managed Linux runtime from 0.1.9 the Podman service schedules native checks itself, with no Lando process, systemd timer, or manual trigger: a running app's health moves from healthy to unhealthy on its own, `checkedAt` stays fresh, and `healthcheck.start_interval` checks at the start interval while starting, at the interval after success, and turns unhealthy when the start period ends without success. An older runtime reports `serviceHealth: none` and doctor's `managed-runtime-current` names the update step. Start ready remains invocation-local observed success; durable last-proof storage remains deferred pending identity and invalidation design.
- Doctor shell checks and fixes produce redacted transcripts at `<userCacheRoot>/logs/doctor/<run-id>.transcript`; `--transcript-only` prints them. Core `ShellRunner` invocations publish `pre-shell-exec` and `post-shell-exec` except explicitly private `capture: true` calls, which neither stream nor publish command/output events (§10.5.1). Release/codegen scripts use `Bun.$` for shell shapes and `Bun.spawn` for argv shapes.
- Lifecycle and tooling events compose; CLI events use canonical ids regardless of aliases.
- Routes cover hostname, port, path, wildcard, and object forms; route filters express request/response headers provider-neutrally; certificates support disabled, generated, and custom forms with required SANs; host access uses `host.lando.internal` and `LANDO_HOST_IP` when supported. Service `networks:` joins app-owned and external networks additively on every bundled provider; destroy removes owned ones and never touches external ones.
- `lando.host-proxy` binds `<userDataRoot>/run/<app-id>-<root-hash>/container/sock` in a container-facing directory every session reuses, unlinks it on stop/finalization, and installs deterministic `xdg-open`/`open`/`lando` shim behavior through authenticated `openUrl`, mount-contained `openPath`, and `runLando` requests. The opener aliases intentionally shadow image openers under `/usr/local/bin`, accept one target without flags, and never persist session binds. The shim is the static in-container helper and runs in glibc, musl, and distroless images.
- `openPath` reveals the canonical target in the host file manager and MUST NOT launch it: container-writable app files may be executable scripts, bundles, or desktop entries. Linux opens only the target directory or a file's parent directory; macOS uses `open -R` even for directories; Windows uses Explorer `/select,` and ignores its unreliable exit code. URLs alone reach the scheme-checked URL opener. Existing `lando open` launch behavior is unchanged.
- The core-owned host proxy enforces token auth, URL schemes, authoritative child command admission, recursion, and concurrency. Every accepted call runs in a fresh child reading current disk config and plugins, with sanitized environment and authoritative roots. Children publish redacted execution hooks after bootstrap; transport rejections and per-call outcomes use bounded worker-log diagnostics without payloads. Lifecycle commands are forbidden by `HostProxyAllowlistConflictError`.
- Every top-level Lando 3 healthcheck form that Lando 3 ran, on API-4 `type: lando`, raw, and catalog services, maps to readiness, including false, strings, argv, objects, user, retry, and delay; commandless `true` and API-4 `l337` healthchecks are dropped with diagnostics. Nested Compose checks remain native. Lando 4 HTTP/TCP readiness and native healthchecks run through the mounted static helper (§6.7). SSH loading supports disablement and allowlists and defaults to the sidecar agent; `sshAgent.mode: host` forwards the host agent through the same relay, and `gpgAgent.forward: true` forwards the host gpg-agent. SQL plugins can expose import/export. Mount includes/excludes are per bind, and a nested include reopens a host path over its shadow.
- Eligible slow-provider app mounts use the selected `FileSyncEngine`; canonical config MUST NOT expose engine identity. The bundled `@lando/file-sync-mutagen` requires Windows prepared-volume support, provisions pinned binaries under `<userDataRoot>/bin/`, uses its Lando-owned daemon endpoint, ignores system Mutagen, and is doctor-visible.
- File-sync lifecycle and conflict/progress events publish with home-path normalization. `MountPlan.realization` derives from provider capability, engine eligibility, `appMount.accelerate`, global `defaultFileSyncEngine`, and whether the app is a scratch app, which is never accelerated; every accelerated plan requires two-way-safe mode and exact exclusion patterns (§6.4). Mutagen must pass the contract/performance suites; `passthrough` is a policy with no engine to test. With no eligible automatic engine, including library mode without discovered engines, planning uses ordinary binds and records why. Explicit unsupported choices fail; operational failures after acceleration is planned never silently downgrade. Info distinguishes desired and recorded applied policy without claiming daemon health (§6.10).
- Supported Compose input is normalized without silent loss; provider details require explicit extension or native capability.
- Plugins install from npm or Git. Git installs pin the approved commit; updates never switch to npm or inherit approval for a new commit (§9.6). Compiled binaries load validated absolute `file://` external modules while bundled plugins remain static; module paths MUST stay within package roots.
- Logger, renderer, and tooling engine are configurable. Missing providers produce installation guidance.
- Compiled level-`none`, `minimal`, and `tooling` commands meet §2.1 p95 budgets. Level-`none` uses embedded data without OCLIF or services; `bin/lando.ts` short-circuits recognized shapes and falls through unknown flags; bytecode and generated static bootstrap layers are mandatory.
- App discovery is memoized only within an operation (§7.1), not persisted in a CWD index. Hot-path caches are versioned binary data; incompatible headers regenerate. The command-registry manifest is build-embedded, not a runtime cache.
- Renderer first paint, spinner, and table-header budgets hold. Telemetry never blocks, changes exit status, or hangs shutdown. Zero-subscriber event publication is a no-op. Bootstrap levels are sequential while independent in-level IO is concurrent.
- `lando events --follow --format json` streams traces. `lando uninstall --dry-run` reports ownership; `--yes` alone removes only Lando-owned binary/data/cache paths and no provider resources; `--purge` additionally removes verified Lando-owned provider resources per §17.7, and `--purge --undo <id>` (or `--undo all`) also undoes a host change setup recorded while the host still shows exactly what setup did.
- Hot tooling uses only command and plan caches; an invocation-time route-fact read is not the hot path and reads the applied record and router authorities after planning. Routine post-build local development with default acquisition policy works offline unless user work or absent remote artifacts require network; explicitly authored pull and build policies retain the connectivity requirements in §6.13.3. Lando-owned host HTTP egress honors corporate proxies and custom CAs through the Effect `HttpClient` boundary, subject to the exceptions in §10.3.1. `lando setup` offers containers the CA and proxy the host network needs (§10.3.1). Build-container acquisition follows §6.13.3, and builds receive the resolved proxy and CA policy (§6.8). Compiled and interpreted decoders agree on the shared Landofile corpus (§12.5.1).
- `makeLandoRuntime` imports without OCLIF; `EmbeddedAssetService` is host-overridable but not plugin-contributed. `openLandoRuntime(...).app(...)` and `resolveApp(...)` provide typed start/info/exec/stop operations with tagged remediation.
- Retained embedding runtimes meet hot-path budgets after first use; `@lando/core/testing` tears down deterministically; discovery sources are independently opt-in and default to none; multiple runtimes do not share caches/events; library and binary versions match.
- Every §18.5 public surface supports canonical deprecation. `DeprecationService`, doctor, config, docs, JSON Schema, events, telemetry, and warnings derive from one registry; stale or overdue notices fail release with `DeprecationStaleError` or `DeprecationOverdueError`.
- `--no-deprecation-warnings` and `LANDO_DEPRECATION_WARNINGS=0` suppress only renderer lines. Deprecated canonical commands cannot have non-deprecated aliases; violations raise `DeprecationContradictionError`.
- Every executable guide and recipe README regenerates typed runnable scenarios with source-mapped failures. `lint:guides` enforces schemas, hidden/inline/divergence/cleanup rules, and forbids raw shell fences inside `<Guide>`.
- Guide component, frontmatter, matcher, and transcript schemas round-trip and publish JSON Schema. Published redactions are byte-identical. E2E cleanup is idempotent. Recipe README flattening leaves no JSX/imports/unresolved expressions. Library-mode guides execute actual runtime calls.
- Tabbed guides generate each Cartesian variant and transcript with prefixed failure context; non-uniform tab steps produce visible `test.skip` coverage entries.
- User slugs `global`, `global-<16 hex>`, and `scratch-<base>-<6 hex>` raise `AppIdReservedError`. Launching a user app whose id another folder or data root already uses on the same engine raises `AppIdCollisionError` before any mutation (§7.4). `<userDataRoot>/global/` is excluded from cwd discovery. `globalServices:` regenerates the global `.lando.dist.yml`, starts through `meta:global:*`, and supports `<service>.global.internal` only with shared networking.
- `AppFeature.requires.globalServices` auto-starts requirements or raises `GlobalServiceMissingError`. `apps:poweroff` includes global services unless `--keep-global`. In managed mode, app start after `apps:poweroff` or a host reboot starts the SSH agent sidecar and waits for its agent, restoring forwarding without `lando setup`; a sidecar failure warns and never aborts start. `meta:global:restart` and `meta:global:rebuild` revalidate router startup so a cleared watcher condition clears its persisted record (§20.6.5). The `@lando/proxy-traefik` router layer requires paired router/global contributions or raises `ProxyContributionPairError`.
- `@lando/service-mailpit` contributes its service type, global service, and framework-aware mail env feature. `global:` alias prefix is reserved. Global-app volumes carry `dev.lando.app: "global"` and the standard storage labels (§6.5).
- Fork scratch apps copy into `<userDataRoot>/scratch/<scratch-id>/root/` with exclusions and distinct labels; recipe scratches honor `baked`/`cwd` isolation. `--mount-cwd=<path>` adds one bind under any mode and never changes the mode; its bare, spaced, and empty forms and `--isolate=none` exit `2` with `MalformedCliFlagValueError` before bootstrap. A full fork copy has one content contract on every host (§21.4.1).
- Scratch global storage rewrites to app scope unless `--share-global-storage`; routes use `ScratchHostnameSuffix` unless overridden. Foreground scope interruption destroys all scratch state; detached state persists in `<userDataRoot>/scratch/registry.bin` and GC reconciles provider labels.
- `apps:poweroff` destroys the scratches it finds after one approval, or keeps them with `--keep-scratch`; an unapproved run stops nothing, one that appears after the answer is kept, and keep flags compose. No user slug may have the shape of a scratch id (§21.2); every consumer still considers both `AppRef.kind` and id.
- Library scratch acquisition finalizes on scope close and remains steady-state under runtime reuse. The scratch contract suite covers copy, recipes, isolation, storage rewrite, routes, finalization, registry concurrency, and orphan GC.
- Programmable execution remains opt-in and local-development-first: minimal host work needs no app/provider, borrowed apps survive closure, config-backed scratch retains its source, admission survives captured-context delegation, process outcomes remain truthful, and artifacts follow explicit lifetime ownership. Existing commands/hooks/budgets are unchanged (§22).
- Templates run no host code, never overwrite, restore, or delete a pre-existing file, and need consent keyed to a digest of what they run; recipes run nothing (§23, §8.8).

- Compatible stock Python services share one app-scoped environment; fresh consumers wait for requirements preparation, unchanged warm starts skip the job, and unchanged tracked inputs remain offline after stop/start. A failed first apply leaves the job logs available. Selected restart permits additive updates while an unselected sibling runs (§5.3, §6.5.1, §6.12.1, §6.15, §8.2, §13.1).

### D. Why OCLIF (and not `@effect/cli`) — historical decision

OCLIF was originally selected for its mature plugin manifest, lazy-loading, install, and update ecosystem despite adapter costs around Effect and typed flags. Compiled Bun binaries later proved unable to use supported OCLIF dispatch because root discovery and runtime module loading require adjacent filesystem packages. The normative architecture is now one native registry and dispatcher for source and compiled modes (§8.4.1); registry completeness, machine-output conformance, and relocated-binary smoke replace the retired dual-dispatch parity design.

### E. Glossary

- **Execution session**: In-process, scope-owned composition context over a retained runtime, not another runtime, app kind, or daemon (§22).
- **Execution environment**: A borrowed App binding or session-owned scratch with explicit lifetime ownership (§22.3).
- **Execution operation**: Typed work composed through existing Effect services, not a mandatory serialized job or workflow step (§22.5).
- **Execution artifact**: Explicitly captured private file bytes and a metadata reference, distinct from a runnable provider artifact (§22.8).

- **Adapter** — Plugin Layer implementing a port.
- **AppPlan** — Provider-neutral, schema-validated desired state for one app.
- **Artifact** — Provider-specific runnable asset.
- **BootstrapLevel** — Command declaration of required runtime depth.
- **Canonical command id** — Unique `<namespace>:<segments…>` identity; aliases never change events, caches, or API identity.
- **Command alias override** — App or global `commandAliases.custom` rebinding of a top-level alias while preserving the canonical id.
- **Command framework** — `CommandFramework` argv/help/registry abstraction; the default is the native shared dispatcher (§8.4.1).
- **Command namespace** — Core `app`, `apps`, `meta`, or a plugin-owned topic.
- **Command step** — Tooling `cmds[].command` invocation of a validated canonical command with lifecycle and bootstrap propagation.
- **Config translator** — Explicit plugin conversion from an external config source to a Landofile fragment and diagnostics.
- **Dependency environment** — An app-scoped dependency tree shared by compatible services and prepared by a required completion job when a consumer starts (§6.5.1).
- **DeprecationNotice** — Canonical schema for `since`, `removeIn`, severity, replacement, note, and optional documentation/ticket metadata (§18.2).
- **DeprecationService** — Service that records, deduplicates, publishes, and reports deprecated-surface use.
- **`deprecation-used` event** — Event emitted for registered deprecated-surface use.
- **Effect** — Runtime composition framework.
- **Embedding host** — Bun program constructing a Lando runtime instead of or alongside the binary (§16).
- **End-to-end suite** — Compiled-binary tests against a real provider and OS (§13.1).
- **Executable guide** — Authored MDX whose typed components compile to runnable scenarios (§19).
- **Executable-guides suite** — Tests all generated guide scenarios and variants through their declared layers.
- **Tab axis** — Ordered dimension of executable-guide variation; `tabs:` is single-axis sugar and is mutually exclusive with `axes:`.
- **Tab variant** — One Cartesian-product cell with isolated generated test, transcript, and runtime state.
- **Endpoint** — Service listener such as a port, path, or socket.
- **Host proxy** — Core-owned per-app authenticated container-to-host RPC channel (§10.10).
- **Host-proxy allowlist** — Generated canonical ids permitted through `runLando`; lifecycle commands are forbidden.
- **Check** — App-level post-start probe (`http`, `command`, `tcp`, or plugin kind) judged by declarative rules into a verdict; reports, never gates (§10.5.2).
- **Entry point** — Documented `package.json#exports` path of `@lando/core`.
- **Feature** — Ordered, idempotent service-plan transformation.
- **File sync engine** — `FileSyncEngine` implementation for accelerated app binds; the bundled `@lando/file-sync-mutagen` is eligible on Windows with prepared-volume provider support.
- **File sync session** — Scoped engine session for one accelerated mount, identified by `FileSyncSessionRef` and `mountKey`.
- **`bindMountPerformance` capability** — Provider declaration of `native`, `slow`, or `none` bind behavior.
- **Mount realization** — Planner-chosen `passthrough` or `accelerated` value on a bind entry; only the app mount can be `accelerated`.
- **Fragment** — Pure partial Landofile loaded through `includes:`.
- **Global app** — Reserved app `global`, one per data root, under `<userDataRoot>/global/` for cross-cutting services (§20).
- **`globalServices:` contribution surface** — Plugin declarations merged into the global app's generated distribution Landofile.
- **`GlobalAppService`** — Lazy service owning global Landofile generation, planning, and lifecycle.
- **Imperative shell** — CLI or embedding-host layer that runs Effect programs.
- **Include** — Local, git, npm, or registry reference to a fragment.
- **Layer** — Effect service provisioning and lifetime mechanism.
- **Library API** — Public semver-stable `@lando/core` surface.
- **Manifest** — Plugin declaration of contributions, requirements, and metadata.
- **Plan cache** — On-disk schema-encoded `AppPlan` for hot paths.
- **Port** — Service tag and interface on which core depends.
- **Provider** — `RuntimeProvider` implementation realizing app plans.
- **Recipe** — Source of a Landofile and its support files, with questions. The generated Landofile reads persisted answers and selects overlays without executing the recipe (§8.8).
- **Recipe suite** — Tests bundled scaffolds, including equivalence between edited options and fresh init (§13.1).
- **Renderer** — Plugin rendering progress, tables, and messages.
- **Route** — Host-facing HTTP/TLS mapping to endpoints.
- **Route filter** — Provider-neutral request/response transformation.
- **Scenario suite** — Public-library tests against `TestRuntimeProvider`.
- **Schema** — Effect Schema runtime-validated contract.
- **Scratch app** — Scope-bounded app whose resources and materialized state are purged at lifetime end (§21).
- **Scratch id** — Stable scratch identifier whose shape no user slug may have.
- **`AppRef.kind`** — `user | global | scratch` discriminator that partitions app identity.
- **`ScratchAppService`** — Lazy service owning scratch acquisition, materialization, lifecycle, registry, and orphan GC.
- **`ScratchHostnameSuffix` route filter** — Built-in scratch hostname collision-avoidance filter.
- **Scratch registry** — `<userDataRoot>/scratch/registry.bin`, reconciled with provider labels for list and GC.
- **Scope** — Effect lifetime tracker that finalizes resources on close, failure, or interruption.
- **Service base** — `l337` raw artifact or opinionated `lando` service.
- **Service feature** — See **Feature**.
- **Service info** — Provider-neutral runtime metadata returned by app info.
- **Service plan** — One service's contribution to an `AppPlan`.
- **Service type** — Plugin resolver for `type: <name>` producing normalized config and features.
- **Subscriber** — Manifest-declared plugin event handler.
- **TaggedError** — Effect Schema error with discriminating `_tag`.
- **Template** — Directory with a `template.yml`, a file tree, and steps that generates a project or adds to one through `lando create` (§23).
- **TestRuntime** — Pre-composed in-memory testing Layer from `@lando/core/testing`.
- **Tooling** — User-defined commands materialized from Landofile `tooling:` under `app:` by default.
- **Transcript** — Redacted generated capture of scenario runtime behavior and inspected artifacts.
- **ScenarioContext** — Per-scenario Effect service binding test directory, runtime, variables, events, and transcript writer.
- **Tooling task** — Taskfile-inspired node with commands, dependencies, expressions, status, and execution metadata.
- **ToolingEngine** — Pluggable executor for compiled tooling graphs.
- **Top-level alias** — Optional bare invocation path sharing its canonical command's identity.

---

*End of SPEC.md*
