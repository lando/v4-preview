# Lando v4 status and release bars

No public Lando v4 release has shipped. This file records what is built and what each release must prove before it is tagged.

**This file never decides what may be worked on.** A capability that is not built is in scope whenever a task asks for it: build it to its spec section, and author any missing design in that section first. Release stages gate tags, not merges. Only §14.1 and the part-level non-goal sections put work out of scope.

**Feature freeze: not in effect.** A freeze exists only when a maintainer replaces this line with a dated declaration.

## Release ladder

| Stage | Version / channel | Artifacts |
| --- | --- | --- |
| Alpha (current) | `4.0.0-dev.N` on `dev` | Unsigned GitHub prereleases |
| Beta | `4.0.0-beta.N` on `next` | First Beta tag |
| RC | `4.0.0-rc.N` on `next` | First production-signed distribution |
| 4.0 GA | `4.0.0` on `stable` | Promoted from the last green RC |
| 4.x | Later minors | Release vehicles only; no work is reserved for them |

Earlier private phases (MVP and the internal Alphas and Betas) are pre-alpha history, not a forward plan.

## Release bars

### Alpha (`4.0.0-dev.N`)

Exit when:

1. Live `lando setup` and `lando doctor` pass on all six targets: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64`, and `windows-arm64`.
2. Drupal and Rails journeys pass on all six targets: start the app, run recipe tooling, and run `lando info`.
3. On `darwin-x64`, the supported path is Docker Desktop through `provider-docker`; `provider-lando` stays fail-closed there.
4. Public artifacts are unsigned `4.0.0-dev.N` builds on `dev`.

Status (2026-12-17): main CI publishes unsigned six-target GitHub prereleases; no `4.0.0-dev.N` npm package has been published. Live `platform-readiness`, `drupal-journey`, and `rails-journey` currently run on Linux x64 and Linux arm64 only. macOS and Windows self-hosted runner coverage is deferred until those runners exist. Criteria 3 and 4 hold.

### Beta (`4.0.0-beta.N`)

Exit when known Alpha blockers are fixed and the candidate is ready for RC.

### RC (`4.0.0-rc.N`)

RC is the first stage that requires production signing, notarization, SBOM, SLSA provenance, curl-pipe installers, and self-update on the release matrix (§17.9). Alpha and Beta do not.

Exit when every §17.9 binary-shipping item is green on the release platforms and two RC iterations have zero blocker bugs.

Status (2026-12-28): signing, notarization, SBOM, provenance, and cosign stages exist in the manual signed-release orchestrator and are credential-gated; CI wires none of them. `meta:install`, the per-release `install.sh` and `install.ps1`, and `lando update` exist. The live install surface is GitHub Release binaries and the installers attached to the same release, as unsigned dev prereleases only. `update.lando.dev` channel manifests are not live, and `get.lando.dev` serves no Lando 4 installer and is not an install surface (§17.7).

### 4.0 GA

Tag `4.0.0` from the last green RC onto `stable`. The GA tag adds only version bumps and RC bug fixes.

## Capability status

Audited against `main` on 2026-11-05. **Built** means reachable from the CLI or library. **Partial** means some runtime exists, and the note names what is missing. **Contract only** means SDK schemas, service tags, or a `NotImplementedError` stub exist without a runtime. **Not started** means nothing exists beyond the spec. Update a row in the change that moves it.

Built and not listed below: the Effect runtime and SDK contracts; the service-type catalog, recipes, tooling, and events, including `lando:` steps; global and scratch apps; the `lando`, Docker, and Podman providers; Mutagen file sync, proxy, CA, setup, doctor, and uninstall; schemas, telemetry, machine output, and MCP over stdio; `lando open`, `lando run`, and the Landofile version constraint; host SSH-agent and gpg-agent forwarding; the `env` and `1password` secret stores; and the `@lando/core/testing` export (not yet published to npm).

### Remote sync, hosters, and sharing

| Capability | Spec | Status | Notes |
| --- | --- | --- | --- |
| `RemoteSource`/`Dataset` orchestration for pull, push, and remotes | §10.12 | Partial | Engine operations, CLI commands, and library handles are wired and fail closed without plugins. No bundled `RemoteSource` or `Dataset`; no `switch`. |
| `CodeSync` | §10.12.1 | Not started | Contract-suite doubles reject code-tree bindings. |
| Remote protection | §10.12.8 | Partial | Environment-level `protected`/`protectedByDefault` and push `--force` exist; target-bound approval does not. |
| Tethered sessions | §10.12.5 | Not started | Only an MCP never-allow entry for `app:remote:tether`. |
| Vendor tools | §10.12.4 | Contract only | `RemoteToolMissingError` and `capabilities.tool`; the engine never runs a vendor tool. |
| Bundled `dotenv` config `Dataset` | §10.12.7 | Not started | The config Dataset is distinct from service `dotenv` (§6.2) and tooling `dotenv` (§8.5). |
| `lando` and `lando-session` secret stores, durable grants | §9.5.1 | Not started | |
| SSH identities for remotes | §10.4 | Not started | Host agent forwarding is built. |
| Hoster init sources | §8.8.13 | Not started | Git, tarball, npm, and registry recipe init are built. |
| Local-snapshot translation and `remote-metadata` cache | §7.4.2, §12.1 | Not started | The `ConfigTranslator` framework is built. |
| Pantheon, Acquia, and Upsun connectors; hoster recipes | §10.12, §8.8 | Not started | |
| `TunnelService` and `lando share` | §10.2.2, §24.6 | Partial | Share, list, stop, and the tunnel registry are wired; no bundled `TunnelService`; `TunnelVisibility` (`private`/`public`), sensitive-target `--allow-public` guard, and optional `@lando/tunnel-tailscale` plugin are not started. |

### Renderer and CLI

| Capability | Spec | Status | Notes |
| --- | --- | --- | --- |
| Rich render events (`code.snippet`, `diff.render`, `markdown.block`) | §8.9.4 | Partial | Schemas plus plain and JSON fallbacks; no rich TTY presentation or core emitters. |
| Renderer panel slots | §8.9.5 | Contract only | Schemas, manifest validation, and the contract suite; no runtime or bundled panel. |
| Keymap overrides and help overlay | §8.9.6 | Partial | Action vocabulary and `KeymapConfig` schema exist; the renderer uses fixed task-tree keys, with no global `keymap:` wiring and no overlay. |
| Interactive `app:logs --follow` viewer | §8.9.8 | Not started | Line-mode follow works; `--no-viewer` is a no-op. |
| `meta:events:follow` | §8.2 | Contract only | Registered deferred command returning `NotImplementedError`. |
| Task-tree `--tail`, `--expand`, and `--collapse` flags | §8.9 | Not started | Flags fail with remediation; Enter/Esc expand and collapse keybindings are built. |
| MCP streamable HTTP transport | §10.14, §24.5 | Not started | Stdio only; host loopback `--transport http` and per-app sandbox-bridged Unix-socket MCP are specified in §10.14 and §24.5. |
| `registry:<id>` includes | §7.7.1 | Not started | Local, `user:`, git, and `npm:` includes are built. |
| Git plugin installs and updates | §9.6 | Built | Per-install trust and commit pins are separate from npm grants. `file:` is a Git transport, not directory or tarball installation. |
| Private Landofile overrides | §7.2, §7.8, §10.8, §10.9 | Built | Setup maintains per-user Git excludes; doctor checks coverage. Start, app doctor and lint warn about tracked or unignored overrides. |
| Live MCP tooling catalog replacement | §8.5.1, §10.14 | Partial | Tooling descriptors are captured at session start. Reading `lando://diagnostics` refreshes the session app's tooling tools and unavailable-command records, including removal (§10.14); freshness checks on `tools/list` and before a tooling call are not built, so a client that does not read the resource still reconnects. Mid-session plugin tool additions and same-id variants are built (§10.14); atomic whole-catalog replacement remains open. |

### Runtime, checks, and build

| Capability | Spec | Status | Notes |
| --- | --- | --- | --- |
| Parked services | §6.2.6, §5.3, §8.6 | Done | `lando start -s <service> --park`, `StartAppOptions.park`, and tooling `whenStopped: park` run Lando's holder in place of a service's own process on every bundled container provider. The Node manager wrappers, the PHP `composer` wrapper, and the `jekyll` recipe's tooling declare `park`; no other bundled tooling does. |
| Derived services | §6.2.7, §6.13 | Done | `from` shares an ordinary service's image and mounts with an independently selectable process. Sources with `build.prepare` steps are refused until preparation can run without starting the source (#3593). |
| HTTP scanner verdicts | §10.5.2 | Done | The HTTP scanner classifies redirects by origin, distinguishes router and server failures, and reports idle application listeners as neutral `expected`. |
| Declarative app checks | §10.5.2 | Partial | HTTP scanning ships through `scanner`, and `app:check` reruns those HTTP checks through the URL scanner (opt-out `scanner: false`); the Landofile `checks` replacement, rules, and `command` and `tcp` kinds are not implemented. |
| Programmable execution | §22 | Not started | The §22 contracts are on `main`, so nothing blocks implementation. Build in dependency order: contracts and retained runtime; configuration-backed scratch and admission; environment, process, and artifact integration; public access, guides, and performance proof. Each slice includes its tests. |
| Templates and `lando create` | §23 | Partial | `lando create` writes files from local templates and files-only Git or reviewed-index templates (`index:<name>`, `sources.indexUrl`, `--index-url`) with durable native consent receipts (`meta:templates:trust`, `template-consents.json`) and one-time `--yes`. Local templates also support rules and merges, and an interactive create installs missing `requires.plugins` registry packages after a plugin trust prompt. A local template can apply bundled templates and local templates from its own directory, including ones that apply others, through steps with their own `path`, `instance`, independently addressed questions, and parent-scope answer mappings; `requires.templates` applies missing local requirements first. The whole-file engine, private include editor, reviewed-index decoder, consent decisions, and files-only consent receipts are implemented. Every source runs through one pipeline (acquire, plan, approve, publish) and returns the `CreateResult` union from `@lando/sdk/schema`; template errors are published from `@lando/sdk/errors`. A required template whose `detect` is true is skipped, and a `conflicts` entry refuses the run with `TemplateRequirementError` when that template is selected in the same run or its `detect` is true; both are evaluated while answers resolve, so `--dry-run` and `templates:validate` apply them too. `lando create --add` applies a template to an existing project: files and declared merges under a destination inside it, and a Lando fragment with its include added to an editable YAML root, published as one batch. Existing files change only through declared merges and that include. A Git or reviewed-index template needs `--trust` or an accepted prompt on every `--add` run and saves no receipt. `templates:validate` also evaluates `checks` and required-plugin presence. `lando templates` and the picker list bundled and reviewed Git templates by the ID `lando create` accepts; a bare id is bundled only, an unknown name gets suggestions without network access, and an index that cannot be loaded leaves the bundled templates with a warning that names the cause. MCP serves `apps:create` for new projects behind an exact plan digest; `--add` is native CLI only. The full source catalog, plugin contributions, general step execution, and executable-step consent transfer remain open (#2469, #2511). Container steps depend on programmable execution (§22) and configuration-backed scratch (§21.4.3). The Drupal site recipes still use their first-start scaffold helpers (§8.8.10, §8.8.16). |
| Recipes that run nothing | §8.8 | Partial | Recipes declare `messages` instead of actions, render support files by template suffix, and need consent before a local `recipe.ts` runs. The `mean`, `node-postgres`, and `hugo` recipes still ship starter code as support files until bundled templates take it (#2512). |
| Dynamic prompt choices (`ChoicesFrom`) | §8.10 | Not started | Command-backed choices are removed; prompts offer static `choices` only. Expression and plugin choice sources, with `ChoicesUnavailableError`, arrive with template questions (#2507). |
| One source locator for `init` | §23.3 | Partial | Recipes, includes, plugin installs and updates, and `create` share Git locators and the commit store. The full cross-scheme locator and `init` flag migration remain open (#2503). |
| `lando` whole-file blocks; interpreter-only bundled engines | §7.3 | Partial | The core engine and bundled Mustache run in the compiled CLI. Handlebars is no longer bundled. The project-template file consumer is tracked separately below. |
| Project host approval | §7.9 | Done | A project needs approval before Lando evaluates a TypeScript Landofile or uses host access through tooling, events, dynamic variables, Bun shell scripts, external bind mounts, secret files, env files, or build folders, container settings that give a service more of the computer or send its output elsewhere, or personal SSH and GPG agent forwarding, and before it reads a host environment variable that is set, except for a short list of common names, or uses a secret reference; an operation asks once at its start and afterwards only checks; `lando app:trust` and `--trust-project` save approvals, except for a scratch app or a task that owns the flag, and `lando app:trust --revoke` revokes them. A Git-backed include needs approval when it requests host Git credentials, or when its entry reads a host environment variable that needs one; other project-authored Git sources remain open (#3397). Network egress and agent sandbox enforcement are tracked separately (#3676, #2912, #2911). |
| Git over HTTPS without host git | §12.8 | Built | HTTP(S) recipes, `extends:` parents, includes, plugins, templates, and build sources use the bundled Git implementation; SSH and local Git repositories use host Git. `gitInit` uses it when `lando create` steps land (#2469). |
| Readiness scheduler extraction | §5.3, §10.5.1 | Not started | Providers still run readiness attempts inline. |
| Durable readiness last-proof storage | §6.10 | Not started | Needs an identity and invalidation design first. |
| Full Bun config-source isolation for child processes | §9.6 | Not started | Network and CA projection are built. |
| Error, event, service, template-step, API-report, acceptance-index, Mutagen-client, and plugin-template generators | §17.2 | Not started | |
| Guide case files | §19.7 | Not started | Guide discovery reads only `.mdx`. Tracked in #2523. |
| Background scenario runs | §19.4 | Partial | `ScenarioContext.startCli` supports scoped pipe dialogues on both layers. Workspace-file readiness and caller signal delivery remain in #2524. |
| Home guides own feature tests | §19.1, §19.9, §19.10, §19.12 | Partial | The home-guide map, its coverage gate, the guide drift gate, and affected selection of home-guide scenarios are built. The map has rows only where a scenario exercises the source, with one documented exception: `data-helper-reclaim` is owned by `docs/guides/tutorial/app-lifecycle.mdx` because that page documents the behavior, although its scenarios do not exercise reclamation. Shared and unexercised sources are unmapped. Case files neither satisfy drift nor select a guide until they compile (#2523). Duplicate live suites: #2526. Migration of `core/test/live`: #2528. |
| `<Run shell>` | §19.3 | Contract only | The harness fails it with `NotImplementedError`; build or remove it in #2527. |
| Multi-provider apps | §5.9 | Not started | One provider per app. |
| Whole-app storage reset | §6.5.2, §6.15 | Not started | `lando storage:reset` requires named services. `lando destroy --volumes` followed by `lando start` is the whole-app path. |
| `storage:*` commands | §6.15 | Shipped | `storage:list`, `storage:prune`, and doctor `unused-volumes` report and remove volumes no plan mounts (#2315); no former-service attribution. |
| `apps:gc` orphaned data roots | §8.2 + §5.3.1 | Built | Reports and, with per-row consent, removes containers and networks left by a deleted data root on a local engine (#3681); named volumes are never removed by this rule (§5.3.1), and deleted managed runtimes' port forwarders are out of scope. |
| Recovery snapshot before a storage reset | §6.5.2, §10.11.2 | Not started | The reset takes no snapshot; the follow-up is #2898. A design must settle: capture that fails closed, including with no container to prove the mount; a retention budget that does not evict SQL recovery points; seeding judged against the server version observed on the fresh volume; which credentials win after a physical seed; and stores with no series contract. |
| §14.2 extension constraints: OS-keychain store, persistent agent, explicit `global:` dependencies, service-type `topLevelAlias` | §14.2 | Not started | Each has its trigger condition in §14.2. |
| Install surfaces beyond GitHub Release binaries and their attached installers | §17.7 | Not started | Outside the current install contract; adding one extends §17.7 and §17.8. |

### Agent-based development

| Capability | Spec | Status | Notes |
| --- | --- | --- | --- |
| Service profiles (`services.<name>.profiles`, `--profile`, `LANDO_PROFILES`) | §6.2.4, §24.2 | Partial | Worktree creation selects profiles and checks dependencies for the initial activation. General lifecycle selection, environment defaults, and retention are not built. |
| `AgentProvider` plugin abstraction, `agent:` config, and `app:agent:*` sandbox lifecycle | §4.2, §9.5, §24.3 | Not started | Vendor-neutral contract; individual coding-agent providers (OpenCode, T3, Claude, Codex, etc.) ship as plugins. |
| Container egress isolation (`egress: none`, `internalNetwork` capability, router isolation aliasing, side-channel closures) | §5.4, §6.2.8, §8.6, §10.1, §10.2 | Not started | Phase 1: whole-app and per-service air-gapping with zero worker overhead, live IPv4/IPv6/DNS/host-gateway negative probes, and non-sandbox widening confirmation. |
| Core `EgressProxy` (`egress: allowlist` and host-side `SecretStore` header injection) | §6.2.8, §7.9, §10.15, §24.4 | Not started | Phase 2: core-owned detached per-app service-keyed egress worker, port-443 `CONNECT`, post-resolution SSRF IP pinning, ephemeral in-memory egress CA, and §7.9 host approval. |
| Multi-store app checkpoints (`app:checkpoint:*`) | §10.11.3, §24.7 | Built | Create, list, restore, remove, and prune work within one app. Checkpoints protect their `DataMover` snapshots from pruning, including SQL and SQLite snapshots. Restore saves a recovery checkpoint by default. `app:worktree:create --from-checkpoint <id>` seeds a worktree app's fresh stores from the source app's checkpoint. |
| Parallel git worktree environments (`app:worktree:*`) | §24.8 | Built | CLI and `runtime.worktrees` create or adopt isolated apps, seed from live data or a checkpoint, list them, and guard teardown. |
| Workspaces (`apps:workspace:*`, `workspace:*`) | [`workspaces.md`](./workspaces.md) | Partial | The engine owns durable client and target requests, locking, admission, reconciliation, and recovery receipts, and the internal Git operations of §8 (workspace repositories, bundle transfer, fetch ref) exist in `@lando/git`; Git inspection/patch export, commands, SSH and MCP wiring, and exact-root lifecycle adapters are still pending. Core-owned local and SSH placement of apps in standalone Git repositories with CPU/memory budgets, per-container `deploy.resources` ceilings, live host headroom, Git bundle/patch transfer, digest-matched §7.9 host-exposure inheritance, container-only `workspace:exec`, and recovery. Reuses the §24.8 app setup in `@lando/engine`; `--agent` and `preview` compose §24.3 and §10.2.2 when present. |
| Pre-trusted verification browser (`cdp`/`bidi` internal-only endpoint) | §24.9 | Not started | CA-trusted internal-only CDP/BiDi browser sidecar or global service contract sharing sandbox egress policy. |
| Agent observability (`app:logs` structured filters, `MailCaptureInspector` + `app:mail:list`/`read`, MCP `app:check`) | §24.10 | Partial | Extends existing logs, app-scoped Mailpit inspection, and app-check surfaces. MCP default-allowed `app:check` is built for HTTP checks. |
| One-command team & agent onboarding (`app:agent:setup`, `app:agent:status`) | §24.11 | Not started | Reconciles plugins, managed skills, secrets, §7.9 approvals, and opt-in client MCP snippets. |

Smaller deferred items are noted inline in their spec sections and in GitHub issues. The same rule applies to them: deferred means not built, not out of scope.
