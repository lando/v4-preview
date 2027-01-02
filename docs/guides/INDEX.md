# Feature Coverage Matrix

This matrix lists every guide the documentation set ships and the feature it serves.
The sections below group guides without a PRD or User Story; they exist as capability
documentation plus executable tests.

`Status` is `Shipped` when the guide file exists on disk and `Planned` when the owning
story has no guide on disk. `bun run check:guide-coverage` checks the status of each
five-column row and verifies that shipped guides exist. Each documentation or template
home guide in `scripts/guides/home-guides.ts` needs a row here. Recipe rows are
informational. The map also drives guide drift and affected-test selection. Each
home guide needs a scenario that exercises its sources.

| PRD | User Story | Feature | Guide Path | Status |
|---|---|---|---|---|
| PRD-01 | US-074 | provider-lando Windows VM lifecycle | `docs/guides/setup/provider-lando-windows.mdx` | Shipped |
| PRD-01 | US-077 | provider-docker on Windows (Docker Desktop) | `docs/guides/setup/provider-docker-windows.mdx` | Shipped |
| PRD-01 | US-078 | @lando/provider-podman opt-in on Linux | `docs/guides/setup/provider-podman-linux.mdx` | Shipped |
| PRD-01 | US-079 | @lando/provider-podman on macOS via Podman Desktop | `docs/guides/setup/provider-podman-macos.mdx` | Shipped |
| PRD-01 | US-079 | @lando/provider-podman on Windows via Podman Desktop | `docs/guides/setup/provider-podman-windows.mdx` | Shipped |
| PRD-01 | US-082 | provider selection precedence + conflict diagnostics | `docs/guides/setup/provider-selection.mdx` | Shipped |
| PRD-01 | US-205, US-206 | safe uninstall and purge choices | `docs/guides/setup/uninstall-and-purge.mdx` | Shipped |
| PRD-01 | US-207 | source and compiled setup conformance through one native dispatcher | `docs/guides/setup/compiled-binary-setup-parity.mdx` | Shipped |
| PRD-02 | US-210 | Provider setup default UX | `docs/guides/setup/provider-auto-setup.mdx` | Shipped |
| PRD-02 | US-211 | Compose subset compatibility matrix | `docs/guides/config/compose-compatibility.mdx` | Shipped |
| PRD-02 | US-213 | Plugin trust commands and postinstall gating | `docs/guides/plugins/trust-postinstall.mdx` | Shipped |
| PRD-02 | US-214 | Trust list/revoke and scope decision | `docs/guides/plugins/trust-management.mdx` | Shipped |
| PRD-06 | US-240 | CLI default-on and library default-off telemetry behavior | `docs/guides/telemetry/defaults-and-precedence.mdx` | Shipped |
| PRD-06 | US-241 | Telemetry opt-out controls | `docs/guides/telemetry/disable-telemetry.mdx` | Shipped |
| PRD-06 | US-242 | Update outcome and deprecation telemetry visibility | `docs/guides/telemetry/update-and-deprecation-events.mdx` | Shipped |
| PRD-03 | US-221 | CLI deprecation warnings and suppression | `docs/guides/deprecations/cli-warnings-and-suppression.mdx` | Shipped |
| PRD-03 | US-219 | Plugin manifest and globalServices deprecations | `docs/guides/plugins/deprecating-plugin-surfaces.mdx` | Shipped |
| PRD-04 | US-224 | JSON Schema artifacts for public schemas | `docs/guides/schemas/json-schema-artifacts.mdx` | Shipped |
| PRD-04 | US-225 | `@lando/sdk/schema` registry and metadata index | `docs/guides/schemas/schema-registry.mdx` | Shipped |
| PRD-04 | US-227 | Generated schema reference pages | `docs/guides/schemas/generated-reference-docs.mdx` | Shipped |
| PRD-05 | US-230 | Scaffold a plugin from a bundled template | `docs/guides/plugins/authoring-new-plugin.mdx` | Shipped |
| PRD-05 | US-231, US-232 | Test and build an authored plugin | `docs/guides/plugins/test-and-build-plugin.mdx` | Shipped |
| PRD-05 | US-233, US-234 | Link and unlink a local plugin | `docs/guides/plugins/link-local-plugin.mdx` | Shipped |
| PRD-05 | US-235 | Dry-run publish a plugin artifact | `docs/guides/plugins/publish-plugin.mdx` | Shipped |
| PRD-07 | US-243 | Public reader-scenario transcripts | `docs/guides/authoring/public-transcripts.mdx` | Shipped |
| PRD-07 | US-245 | Library-mode guides | `docs/guides/embedding/library-mode-guide-scenarios.mdx` | Shipped |
| PRD-07 | US-246 | E2e guide-scenario smoke layer | `docs/guides/authoring/e2e-smoke-scenarios.mdx` | Shipped |
| PRD-07 | US-250 | canonical recipe guide acceptance path | `docs/guides/recipes/canonical-public-transcript.mdx` | Shipped |
| PRD-08 | US-251, US-252 | Release orchestrator rehearsal | `docs/guides/release/local-rehearsal.mdx` | Shipped |
| PRD-08 | US-253 | Deprecation gate in release | `docs/guides/release/deprecation-gate.mdx` | Shipped |
| PRD-08 | US-254, US-255, US-256 | Platform signing overview | `docs/guides/release/signing-artifacts.mdx` | Shipped |
| PRD-08 | US-257 | Bytecode compile and budget | `docs/guides/release/compiled-bytecode-budget.mdx` | Shipped |
| PRD-09 | US-258, US-259, US-260 | Verifying release artifacts | `docs/guides/release/verify-supply-chain-artifacts.mdx` | Shipped |
| PRD-09 | US-261 | Update channels and signed manifests | `docs/guides/update/channels-and-manifests.mdx` | Shipped |
| PRD-09 | US-265 | Update permission remediation | `docs/guides/update/permission-errors.mdx` | Shipped |
| PRD-10 | US-266 | Manual GitHub Releases install | `docs/guides/install/github-releases.mdx` | Shipped |
| PRD-10 | US-267, US-269 | POSIX curl-pipe installer | `docs/guides/install/posix-installer.mdx` | Shipped |
| PRD-10 | US-268, US-269 | Windows PowerShell installer | `docs/guides/install/windows-installer.mdx` | Shipped |
| PRD-10 | US-270 | PATH and setup after install | `docs/guides/install/path-and-setup.mdx` | Shipped |
| PRD-10 | US-271 | Verifying installer scripts | `docs/guides/install/verify-installer-scripts.mdx` | Shipped |
| PRD-02 | US-083 | go service type | `docs/guides/services/go.mdx` | Shipped |
| PRD-02 | US-084 | mongodb service type | `docs/guides/services/mongodb.mdx` | Shipped |
| PRD-02 | US-085 | memcached service type | `docs/guides/services/memcached.mdx` | Shipped |
| PRD-02 | US-086 | valkey service type (dual-scheme emission) | `docs/guides/services/valkey.mdx` | Shipped |
| PRD-02 | US-087 | solr service type | `docs/guides/services/solr.mdx` | Shipped |
| PRD-02 | US-088 | elasticsearch service type | `docs/guides/services/elasticsearch.mdx` | Shipped |
| PRD-02 | US-089 | opensearch service type | `docs/guides/services/opensearch.mdx` | Shipped |
| PRD-02 | US-090 | meilisearch service type | `docs/guides/services/meilisearch.mdx` | Shipped |
| PRD-02 | US-093 | static service type | `docs/guides/services/static.mdx` | Shipped |
| PRD-02 | US-094 | raw Compose passthrough service with route-declared or endpoint HTTP listeners | `docs/guides/services/compose-passthrough.mdx` | Shipped |
| PRD-03 | US-097 | Mutagen host CLI + agent download via `lando setup` | `docs/guides/setup/file-sync-mutagen.mdx` | Shipped |
| PRD-03 | US-099 | exclude patterns (volume-shadow + Mutagen ignores) | `docs/guides/setup/file-sync-excludes.mdx` | Shipped |
| PRD-04 | US-101 | ProxyService + Traefik via global app | `docs/guides/subsystems/proxy-traefik.mdx` | Shipped |
| PRD-04 | US-102 | CertificateAuthority via @lando/ca-mkcert | `docs/guides/subsystems/certificates-mkcert.mdx` | Shipped |
| PRD-04 | US-103 | SshService sidecar (default) plus host-agent forwarding opt-in | `docs/guides/subsystems/ssh-sidecar.mdx` | Shipped |
| PRD-04 | US-104 | native health, lifecycle command readiness, attempt execution, and inspection truth | `docs/guides/subsystems/healthcheck-runner.mdx` | Shipped |
| PRD-04 | US-105 | URL scanner targets and endpoint scan policy | `docs/guides/subsystems/scanner-service.mdx` | Shipped |
| PRD-04 | US-106 | Host DNS for `lndo.site`-style hostnames | `docs/guides/subsystems/host-dns.mdx` | Shipped |
| PRD-04 | US-106 | Open host URLs and reveal app files from containers | `docs/guides/subsystems/host-open.mdx` | Shipped |
| PRD-04 | US-108 | `lando doctor` subsystem walkthrough | `docs/guides/subsystems/doctor-walkthrough.mdx` | Shipped |
| PRD-05 | US-111 | GlobalAppService + reserved id `global`, owned contribution policy and eligibility | `docs/guides/global/install-and-bundled-services.mdx` | Shipped |
| PRD-05 | US-116 | `meta:global:*` enable, disable, reconcile, runtime stop, and explicit data purge | `docs/guides/global/uninstall-and-purge.mdx` | Shipped |
| PRD-05 | US-119 | global-app integration with `lando doctor` | `docs/guides/global/doctor-walkthrough.mdx` | Shipped |
| PRD-06 | US-122 | fork mode (`apps:scratch:start --fork`) | `docs/guides/scratch/fork-existing-app.mdx` | Shipped |
| PRD-06 | US-123 | scratch mode (`apps:scratch:start --from=<recipe-ref>`) | `docs/guides/scratch/scratch-from-recipe.mdx` | Shipped |
| PRD-06 | US-126 | scratch registry garbage collection (`apps:scratch:gc`) | `docs/guides/scratch/scratch-gc.mdx` | Shipped |
| PRD-06 | US-127 | `--mount-cwd=<path>` targeted bind + `--share-global-storage` flags | `docs/guides/scratch/mount-and-share-flags.mdx` | Shipped |
| PRD-06 | US-128 | `apps:scratch:list` + `apps:scratch:info` | `docs/guides/scratch/list-and-info.mdx` | Shipped |
| PRD-06 | US-129 | disposable tool runner (`apps:scratch:run`) | `docs/guides/scratch/disposable-tool-runner.mdx` | Shipped |
| PRD-07 | US-129 | remote recipe sources (git, tarball, npm, registry) | `docs/guides/recipes/remote-sources.mdx` | Shipped |
| PRD-07 | US-136 | programmatic recipe.ts | `docs/guides/recipes/programmatic-recipe.mdx` | Shipped |
| PRD-08 | US-139 | `includes:` + .lando.lock.yml | `docs/guides/landofile/includes-and-lockfile.mdx` | Shipped |
| PRD-08 | US-142 | configuration expressions (parser + evaluator) | `docs/guides/landofile/expressions.mdx` | Shipped |
| PRD-08 | US-144 | whole-file template engines: Lando + Mustache | `docs/guides/landofile/template-engines.mdx` | Shipped |
| Templates | #2507 | Create project files from a bundled, local or files-only Git template | `docs/guides/cli/create-project.mdx` | Shipped |
| Templates | #2510 | [Add a template to an existing project](./cli/create-project.mdx#add-a-template-to-an-existing-project) | `docs/guides/cli/create-project.mdx` | Shipped |
| PRD-08 | US-145 | env overrides | `docs/guides/landofile/env-overrides.mdx` | Shipped |
| PRD-08 | US-148 | `app:config:translate` command | `docs/guides/landofile/config-translate.mdx` | Shipped |
| PRD-08 | US-195 | `app:config:lint` command, including numeric route HTTP binding | `docs/guides/landofile/config-lint.mdx` | Shipped |
| - | - | Raw, merged, and resolved config inspection | `docs/guides/landofile/config-views.mdx` | Shipped |
| - | - | `app:config:explain` recipe provenance report | `docs/guides/landofile/config-explain.mdx` | Shipped |
| PRD-10 | US-159 | tooling bootstrap level + cache-only app-plan read | `docs/guides/tooling/composer-php.mdx` | Shipped |
| PRD-10 | US-163 | service-mode `lando shell` | `docs/guides/tooling/lando-shell.mdx` | Shipped |
| PRD-10 | US-164 | tooling byte-exact streaming, unified sinks, and PTY handoff | `docs/guides/tooling/output-streaming.mdx` | Shipped |
| PRD-11 | US-165 | `meta:plugin:add` against npm | `docs/guides/plugins/install-from-npm.mdx` | Shipped |
| PRD-11 | US-167 | postinstall trust gating (incl. wildcards) | `docs/guides/plugins/trust-and-wildcards.mdx` | Shipped |
| PRD-11 | US-168 | system / user / app plugin discovery scopes | `docs/guides/plugins/discovery-scopes.mdx` | Shipped |
| PRD-11 | US-173 | library-mode defaults | `docs/guides/library/embedding-defaults.mdx` | Shipped |
| PRD-11 | US-272 | Testing API and deterministic TestRuntime | `docs/guides/library/testing-runtime.mdx` | Shipped |
| PRD-11 | US-273, US-274, US-289, US-290, US-291, US-292 | Library entry points, `makeLandoRuntime`, `openLandoRuntime`, and App handles | `docs/guides/library/embedding-runtime.mdx` | Shipped |
| PRD-11 | US-275 | Plugin SDK compatibility declaration | `docs/guides/plugins/sdk-compatibility.mdx` | Shipped |
| EFFECT-V4 | US-663 | Plugin HTTP requests through Effect's `HttpClient` with Lando network trust | `docs/guides/plugins/http-requests.mdx` | Shipped |
| EFFECT-V4 | US-668 | Validate a Landofile in your editor through the published schema | `docs/guides/landofile/editor-validation.mdx` | Shipped |
| EFFECT-V4 | US-668 | Standard Schema views of the Landofile and config contracts | `docs/guides/schemas/standard-schema.mdx` | Shipped |
| EFFECT-V4 | US-669 | `--trace` timing tree and the `trace` JSON envelope field | `docs/guides/cli/trace-a-command.mdx` | Shipped |
| EFFECT-V4 | US-669 | Opt-in OTLP trace export | `docs/guides/cli/export-traces.mdx` | Shipped |
| EFFECT-V4 | US-669 | Host-provided tracer, loggers, and error reporter for embedding hosts | `docs/guides/library/embedding-observability.mdx` | Shipped |
| PRD-11 | US-276, US-277, US-278, US-279 | Linux-x64 binary-shipping acceptance rehearsal | `docs/guides/release/linux-acceptance-rehearsal.mdx` | Shipped |
| PRD-12 | US-280, US-281, US-283 | Bundled default terminal renderer visual language | `docs/guides/cli/terminal-ui-polish.mdx` | Shipped |
| PRD-12 | US-282 | OpenTUI-backed interactive prompts | `docs/guides/cli/interactive-prompts.mdx` | Shipped |
| PRD-12 | US-284 | Terminal renderer visual QA | `docs/guides/contributing/terminal-renderer-visual-qa.mdx` | Shipped |
| PRD-12 | US-425, US-426, US-427, US-428, US-429 | `lando logs` with declared file sources, `--source`, and `--build` | `docs/guides/cli/service-logs.mdx` | Shipped |
| PRD-15 | US-329 | Driving Lando from JSON / an agent | `docs/guides/scripting-with-json.mdx` | Shipped |
| BETA1-PRD-06 | US-398 | `lando mcp` setup and `--list` audit | `docs/guides/agent-native/mcp.mdx` | Shipped |
| BETA1-PRD-14 | US-451 | Host-proxy doctor transport reachability and bounded persisted-worker diagnostics | `docs/guides/subsystems/doctor-walkthrough.mdx` | Shipped |
| BETA1-PRD-14 | US-452 | MCP serve startup, refusal, bounded stdio, and read-only app config | `docs/guides/agent-native/mcp.mdx` | Shipped |
| BETA1-PRD-15 | US-455 | OpenTUI substrate baseline, import discipline, compiled native packaging, and line-mode degradation | `docs/guides/cli/terminal-ui-polish.mdx` | Shipped |
| BETA1-PRD-15 | US-456 | Split-footer task-tree live region, resize replay, full-tail transition, and bounded animation | `docs/guides/cli/terminal-ui-polish.mdx` | Shipped |
| BETA1-PRD-15 | US-458 | Foreground desktop notifications | `docs/guides/cli/terminal-ui-polish.mdx` | Shipped |
| BETA1-PRD-15 | US-459 | Desktop notification policy and `notify:` configuration | `docs/guides/cli/terminal-ui-polish.mdx` | Shipped |
| BETA1-PRD-15 | US-457 | Prompt chrome polish and the frame-snapshot harness | `docs/guides/cli/interactive-prompts.mdx` | Shipped |
| BETA1-PRD-15 | US-457 | Frame-snapshot / visual-QA coverage for the renderer substrate | `docs/guides/contributing/terminal-renderer-visual-qa.mdx` | Shipped |
| ST-PRD-01 | US-483, US-484, US-485, US-486, US-487, US-488, US-489, US-499 | host-global corporate CA / proxy inject into `type: lando` services | `docs/guides/config/corporate-network-trust.mdx` | Shipped |
| ST-PRD-02 | US-490, US-491, US-492, US-500 | `tls.cert` authoring, mkcert Live, active CA selection, and `lando.certs` leaf issuance | `docs/guides/subsystems/certificates-mkcert.mdx` | Shipped |
| ST-PRD-02 | US-494, US-496 | language-runtime CA env table and guide-pack closure | `docs/guides/config/corporate-network-trust.mdx` | Shipped |
| ST-PRD-02 | US-495, US-498 | doctor CA, network-trust, and proxy TLS readiness checks | `docs/guides/subsystems/doctor-walkthrough.mdx` | Shipped |
| ST-PRD-02 | US-495 | global-app doctor certs surface | `docs/guides/global/doctor-walkthrough.mdx` | Shipped |
| ST-PRD-02 | US-497 | Traefik edge TLS certificates from the active CA | `docs/guides/subsystems/proxy-traefik.mdx` | Shipped |

## Core service catalog (capability guides, no PRD mapping)

These service types predate the PRD set, so they are not owned by a PRD
and carry no User Story. Their guides run on the same `provider: test` scenario harness as
the PRD-owned guides above.

| PRD | User Story | Feature | Guide Path | Status |
|---|---|---|---|---|
| - | - | php service type (runtime + wordpress preset) | `docs/guides/services/php.mdx` | Shipped |
| - | - | node service type | `docs/guides/services/node.mdx` | Shipped |
| - | - | stop a service cleanly (signal, grace period, exit code) | `docs/guides/services/stop-cleanly.mdx` | Shipped |
| - | - | TypeScript toolchain on a Node service | `docs/guides/services/node-typescript.mdx` | Shipped |
| - | - | TanStack Start with Drizzle on Postgres | `docs/guides/services/node-tanstack-start.mdx` | Shipped |
| - | - | Prisma 7 migrations on Postgres with a Node service | `docs/guides/services/node-prisma.mdx` | Shipped |
| - | - | Nuxt on Node with Nitro routes and Vitest | `docs/guides/services/node-nuxt.mdx` | Shipped |
| - | - | compile PHP CMS theme assets with a Node sidecar | `docs/guides/services/node-theme-assets.mdx` | Shipped |
| - | - | run Playwright end-to-end tests from an e2e service, browse the report and UI mode through routes, and watch headed runs and the test generator on a desktop service | `docs/guides/services/node-playwright.mdx` | Shipped |
| - | - | run Cypress end-to-end tests headless from an e2e service and open interactive Cypress on a desktop service | `docs/guides/services/node-cypress.mdx` | Shipped |
| - | - | python service type | `docs/guides/services/python.mdx` | Shipped |
| - | - | ruby service type | `docs/guides/services/ruby.mdx` | Shipped |
| - | - | mysql service type | `docs/guides/services/mysql.mdx` | Shipped |
| - | - | mariadb service type | `docs/guides/services/mariadb.mdx` | Shipped |
| - | - | postgres service type | `docs/guides/services/postgres.mdx` | Shipped |
| - | - | pgvector vector search on Postgres 18 | `docs/guides/services/postgres-pgvector.mdx` | Shipped |
| - | - | redis service type | `docs/guides/services/redis.mdx` | Shipped |
| - | - | append daemon flags with `extraArgs` | `docs/guides/services/extra-args.mdx` | Shipped |
| - | - | nginx service type | `docs/guides/services/nginx.mdx` | Shipped |
| - | - | apache service type | `docs/guides/services/apache.mdx` | Shipped |

## Tutorials (capability guides, no PRD mapping)

End-to-end tutorials that exercise several capabilities at once.

| PRD | User Story | Feature | Guide Path | Status |
|---|---|---|---|---|
| - | - | everyday app lifecycle (start / inspect / exec / restart / destroy) | `docs/guides/tutorial/app-lifecycle.mdx` | Shipped |
| - | - | Create and run a Node + Postgres app | `docs/guides/node-postgres.mdx` | Shipped |
| - | - | port a Compose service block and remediate rejected keys | `docs/guides/config/compose-service-block.mdx` | Shipped |
| - | - | share tooling fragments through `includes:` with `kind: tooling` | `docs/guides/tooling/tooling-includes.mdx` | Shipped |

## Bundled template guides

| Template | Issue | Feature | Guide Path | Status |
|---|---|---|---|---|
| `drupal-module` | #2512 | Create a Drupal module | [`templates/drupal-module/README.mdx`](../../templates/drupal-module/README.mdx) | Shipped |
| `full-stack` | #2512 | Create a Node.js monorepo with web and API workspaces | [`templates/full-stack/README.mdx`](../../templates/full-stack/README.mdx) | Shipped |
| `ghost-theme` | - | Create a Ghost theme | [`templates/ghost-theme/README.mdx`](../../templates/ghost-theme/README.mdx) | Shipped |
| `hugo` | #2512 | Create a Hugo site and add the Hugo recipe | [`templates/hugo/README.mdx`](../../templates/hugo/README.mdx) | Shipped |
| `mailpit` | #2512 | Catch your app's mail with Mailpit | [`templates/mailpit/README.mdx`](../../templates/mailpit/README.mdx) | Shipped |
| `mean` | #2512 | Create a MEAN project | [`templates/mean/README.mdx`](../../templates/mean/README.mdx) | Shipped |
| `node-postgres` | #2512 | Create a Node + Postgres project | [`templates/node-postgres/README.mdx`](../../templates/node-postgres/README.mdx) | Shipped |
| `plugin` | #2512 | Create a Lando plugin | [`templates/plugin/README.mdx`](../../templates/plugin/README.mdx) | Shipped |
| `rails` | #2512 | Create a Rails project | [`templates/rails/README.mdx`](../../templates/rails/README.mdx) | Shipped |
| `redis` | #2512 | Add Redis to your app | [`templates/redis/README.mdx`](../../templates/redis/README.mdx) | Shipped |

## Recipe stacks (executable recipe READMEs, no PRD mapping)

Each bundled application-stack recipe ships an executable `recipes/<id>/README.mdx`
guide for configuring and running the stack. Guides use `lando create` when a
bundled starter provides the new-project path and `lando init` to configure a
project through its recipe.

| Recipe | Stack | Guide Path | Status |
|---|---|---|---|
| `lamp` | Apache + PHP + MariaDB | `recipes/lamp/README.mdx` | Shipped |
| `lemp` | Nginx + PHP + MariaDB | `recipes/lemp/README.mdx` | Shipped |
| `wordpress` | WordPress (PHP + MariaDB, WP-CLI) | `recipes/wordpress/README.mdx` | Shipped |
| `bedrock` | Bedrock WordPress (PHP + MariaDB, Composer, WP-CLI) | `recipes/bedrock/README.mdx` | Shipped |
| `wordpress-plugin` | WordPress plugin or theme (nested mount, volume WordPress site, PHPUnit) | `recipes/wordpress-plugin/README.mdx` | Shipped |
| `ghost-theme` | Ghost theme (Ghost 6 + SQLite, mounted theme, Mailpit inbox, gscan) | `recipes/ghost-theme/README.mdx` | Shipped |
| `drupal` | Drupal (PHP + MariaDB/Postgres, Drush; default 11) | `recipes/drupal/README.mdx` | Shipped |
| `drupal-cms` | Drupal CMS 2 (PHP + MariaDB/Postgres, Drush) | `recipes/drupal-cms/README.mdx` | Shipped |
| `drupal-contrib` | Drupal contrib extension (nested mount, volume Drupal site, PHPUnit) | `recipes/drupal-contrib/README.mdx` | Shipped |
| `backdrop` | Backdrop CMS (Apache PHP + MariaDB, Bee) | `recipes/backdrop/README.mdx` | Shipped |
| `craft` | Craft CMS 5 (Apache PHP + MariaDB) | `recipes/craft/README.mdx` | Shipped |
| `joomla` | Joomla (Apache PHP + MariaDB) | `recipes/joomla/README.mdx` | Shipped |
| `django` | Django (Python + PostgreSQL + Redis; optional Celery worker) | `recipes/django/README.mdx` | Shipped |
| `fastapi` | FastAPI (Python + PostgreSQL + Redis) | `recipes/fastapi/README.mdx` | Shipped |
| `mean` | MEAN-style Node API (MongoDB, optional Redis) | `recipes/mean/README.mdx` | Shipped |
| `node-postgres` | Node + Postgres walking skeleton | `recipes/node-postgres/README.mdx` | Shipped |
| `node-api` | Node API (Express, Fastify, or Hono; optional Postgres) | `recipes/node-api/README.mdx` | Shipped |
| `node-ts` | Node with an environment-adaptive programmatic Landofile | `recipes/node-ts/README.mdx` | Shipped |
| `rails` | Rails (Ruby 3.3 + PostgreSQL + Redis; rails, bundle, and rake tooling) | `recipes/rails/README.mdx` | Shipped |
| `symfony` | Symfony (PHP + PostgreSQL/MariaDB, optional Redis, console and Composer) | `recipes/symfony/README.mdx` | Shipped |
| `astro` | Astro (Node; optional Postgres or MariaDB content source) | `recipes/astro/README.mdx` | Shipped |
| `sveltekit` | SvelteKit (Node, adapter picker; optional Postgres or MariaDB) | `recipes/sveltekit/README.mdx` | Shipped |
| `nextjs` | Next.js (Node + Postgres by default; optional auth helper) | `recipes/nextjs/README.mdx` | Shipped |
| `jekyll` | Jekyll (Ruby build service + nginx static frontend) | `recipes/jekyll/README.mdx` | Shipped |
| `hugo` | Hugo (Node build service + nginx static frontend) | `recipes/hugo/README.mdx` | Shipped |
| `eleventy` | Eleventy (Node build service + nginx static frontend) | `recipes/eleventy/README.mdx` | Shipped |
| `empty` | Blank Landofile starter with no services | `recipes/empty/README.mdx` | Shipped |
| `toolbox` | Disposable CLI tool runner on a pinned Debian image | `recipes/toolbox/README.mdx` | Shipped |

## Lando 3 compatibility

Run Lando 4 as `lando` and keep an explicit executable path for Lando 3, then convert an app when you're ready. Each row maps a LANDO3-COMPAT-01 story to the guide that exercises it. Supported conversions and intentional rejections are both covered; a rejection scenario proves the input is refused, not that it converts.

| PRD | User Story | Feature | Guide Path | Status |
|---|---|---|---|---|
| LANDO3-COMPAT-01 | US-619B1 | canonical `lando` executable, installer ownership, and shellenv with existing Lando 3 installs | `docs/guides/tutorial/from-lando-3.mdx` | Shipped |
| LANDO3-COMPAT-01 | US-619B3 | update and uninstall that touch only Lando 4 artifacts | `docs/guides/tutorial/from-lando-3.mdx` | Shipped |
| LANDO3-COMPAT-01 | US-621D | explicit layered Lando 3 conversion with immutable backups | `docs/guides/landofile/convert-from-lando-3.mdx` | Shipped |
| LANDO3-COMPAT-01 | US-622A | read-only Lando 3 leftovers and PATH shadow doctor checks | `docs/guides/tutorial/from-lando-3.mdx` | Shipped |
| LANDO3-COMPAT-01 | US-622B | side-by-side coexistence matrix | `docs/guides/tutorial/from-lando-3.mdx` | Shipped |
| LANDO3-COMPAT-01 | US-622B | supported and rejected conversion matrix | `docs/guides/landofile/convert-from-lando-3.mdx` | Shipped |

## Lando 3 parity (capability guides, no PRD mapping)

These guides close Lando 3 workflow gaps that have no PRD owner, so they carry no User Story.
They document everyday CLI, config, service, tooling, install, and Landofile capabilities on the same `provider: test` harness as the other capability sections.

| PRD | User Story | Feature | Guide Path | Status |
|---|---|---|---|---|
| - | - | Landofile intro: services, primary service, tooling, and proxy | `docs/guides/landofile/your-landofile.mdx` | Shipped |
| - | - | everyday CLI loop map | `docs/guides/cli/everyday-commands.mdx` | Shipped |
| - | - | shell Tab completion | `docs/guides/cli/shell-completion.mdx` | Shipped |
| - | - | list app storage, reset selected service volumes, and prune unused volumes | `docs/guides/cli/storage.mdx` | Shipped |
| - | - | import a SQL dump with exec plus client | `docs/guides/tooling/import-a-database.mdx` | Shipped |
| - | - | develop against PlanetScale with local MySQL and DATABASE_URL | `docs/guides/tooling/planetscale.mdx` | Shipped |
| - | - | `lando ssh` service shell and host keys | `docs/guides/cli/ssh.mdx` | Shipped |
| - | - | `lando apps:poweroff` stop every running app | `docs/guides/cli/poweroff.mdx` | Shipped |
| - | - | `lando open` for the app, a service, a hostname, or a page, and named `pages:` in the Landofile | `docs/guides/cli/open-your-app.mdx` | Shipped |
| - | - | `lando exec` one-off commands, including piped backup and restore of service files | `docs/guides/cli/exec.mdx` | Shipped |
| - | - | Choose a service port, route, or loopback URL with `lando share --target` | `docs/guides/cli/share-target.mdx` | Shipped |
| - | - | `lando init` from a remote source | `docs/guides/cli/init-from-remote.mdx` | Shipped |
| - | - | `lando sources:gc` remote source cache report and prune | `docs/guides/cli/sources-gc.mdx` | Shipped |
| - | - | `lando apps:gc` missing-folder app cleanup and retained file-sync data | `docs/guides/subsystems/doctor-walkthrough.mdx` | Shipped |
| - | - | global config file and precedence | `docs/guides/config/global-config.mdx` | Shipped |
| - | - | offline / air-gapped development | `docs/guides/config/offline-dev.mdx` | Shipped |
| - | - | service timezone configuration | `docs/guides/services/timezone.mdx` | Shipped |
| - | - | per-service scheduled jobs | `docs/guides/services/schedule.mdx` | Shipped |
| - | - | run a worker from another service's build and mounted dependencies | `docs/guides/services/derived-services.mdx` | Shipped |
| - | - | run a BullMQ worker from a Node API's build with Redis | `docs/guides/services/node-bullmq-worker.mdx` | Shipped |
| - | - | service `dotenv` field: settings written into a block of the app's dotenv file | `docs/guides/services/dotenv-files.mdx` | Shipped |
| - | - | switching database service types | `docs/guides/services/switching-databases.mdx` | Shipped |
| - | - | Xdebug with PhpStorm | `docs/guides/tooling/xdebug-phpstorm.mdx` | Shipped |
| - | - | VS Code integration | `docs/guides/tooling/vscode.mdx` | Shipped |
| - | - | install and run on WSL | `docs/guides/install/wsl.mdx` | Shipped |
| - | - | GitHub Actions CI install and drive | `docs/guides/install/ci-github-actions.mdx` | Shipped |
| - | - | `github-actions:list` offline workflow inspection (bundled plugin) | `docs/guides/plugins/github-actions-inspection.mdx` | Shipped |
| - | - | `github-actions:plan` offline event planning (bundled plugin, MCP) | `docs/guides/plugins/github-actions-planning.mdx` | Shipped |
| - | - | external access to app services | `docs/guides/subsystems/external-access.mdx` | Shipped |
| - | - | Traefik host-port fallback when 80/443 are unavailable | `docs/guides/subsystems/proxy-traefik.mdx` | Shipped |
| - | - | how services find each other (service keys, .internal, *.lndo.site) | `docs/guides/subsystems/service-dns.mdx` | Shipped |
| - | - | reach host services and sibling Compose stacks from containers | `docs/guides/subsystems/host-services.mdx` | Shipped |
| - | - | reach another project's services: fold a compose file in with `includes:`, join external and app-owned networks with `networks:` | `docs/guides/config/networks.mdx` | Shipped |
| - | - | in-container agent context markers | `docs/guides/agent-native/in-container-context.mdx` | Shipped |
| - | - | opt-in project-local agent skill pack | `docs/guides/agent-native/project-skills.mdx` | Shipped |
| - | - | app name edge cases and validation | `docs/guides/landofile/app-name-edge-cases.mdx` | Shipped |
| - | - | Landofile with zero services | `docs/guides/landofile/zero-services.mdx` | Shipped |
| - | - | Change recipe options after init: live options, per-machine overrides, and the generated `variants:` block | `docs/guides/recipes/recipe-options.mdx` | Shipped |
| - | - | Drupal stack service and tooling overrides | `docs/guides/recipes/drupal-stack-overrides.mdx` | Shipped |
| - | - | Drupal multisite configuration | `docs/guides/recipes/drupal-multisite.mdx` | Shipped |
| - | - | Run Drupal 11 PHPUnit suites with headless Chrome and check the Drupal 12 limitation | `docs/guides/recipes/drupal-testing.mdx` | Shipped |
| - | - | `app:config:migrate` recipe migration edges | `docs/guides/recipes/migrating-recipes.mdx` | Shipped |
| - | - | PHP version selection matrix | `docs/guides/services/php-version-matrix.mdx` | Shipped |
| - | - | Composer workflows in PHP services | `docs/guides/tooling/php-composer-workflows.mdx` | Shipped |
| - | - | PHP service customization: `extensions:`, extensions outside the catalog, database clients, the baseline, and custom images | `docs/guides/services/php-customization.mdx` | Shipped |
| - | - | PHP tooling command resolution | `docs/guides/tooling/php-command-resolution.mdx` | Shipped |
| L3-PARITY-02 | US-563, US-564 | app-wide tooling defaults, task overrides, and per-app command aliases | `docs/guides/tooling/defaults-and-aliases.mdx` | Shipped |
| L3-PARITY-02 | US-565 | Landofile events-as-tasks at lifecycle points | `docs/guides/landofile/events.mdx` | Shipped |
| - | - | tooling task brackets and service inheritance | `docs/guides/events/task-events.mdx` | Shipped |
| - | - | build step failure recovery: image and app phases, `lando logs --build`, saved build output cleanup | `docs/guides/services/php-build-failures.mdx` | Shipped |
| - | - | PHP security release pickup | `docs/guides/services/php-security-updates.mdx` | Shipped |
| - | - | PHP upload size limits: 100 MB baseline, `ini:` overrides, no web server cap | `docs/guides/services/php-upload-limits.mdx` | Shipped |
| - | - | video uploads in a Symfony app with FFmpeg, raised PHP upload limits, and a derived `from: appserver` transcode worker on a Messenger queue in Postgres | `docs/guides/services/php-ffmpeg-worker.mdx` | Shipped |
| - | - | PHP `ini:` settings: flat php.ini directives, `zzz-landofile.ini` load order, restart without rebuild, refused settings | `docs/guides/services/php-settings.mdx` | Shipped |
| - | - | LAMP stack service variants | `docs/guides/recipes/lamp-stack-variants.mdx` | Shipped |
| - | - | LAMP recipe day-to-day workflow | `docs/guides/recipes/lamp-workflow.mdx` | Shipped |
| - | - | LEMP recipe day-to-day workflow | `docs/guides/recipes/lemp-workflow.mdx` | Shipped |
| - | - | Rails recipe day-to-day workflow | `docs/guides/recipes/rails-workflow.mdx` | Shipped |
| - | - | Rails tests on their own PostgreSQL database, off the dev database | `docs/guides/recipes/rails-testing.mdx` | Shipped |
| - | - | Rails background jobs with Solid Queue in a worker service | `docs/guides/recipes/rails-solid-queue.mdx` | Shipped |
| - | - | Astro recipe day-to-day workflow | `docs/guides/recipes/astro-workflow.mdx` | Shipped |
| - | - | Django recipe day-to-day workflow | `docs/guides/recipes/django-workflow.mdx` | Shipped |
| - | - | FastAPI recipe day-to-day workflow | `docs/guides/recipes/fastapi-workflow.mdx` | Shipped |
| - | - | MEAN recipe day-to-day workflow | `docs/guides/recipes/mean-workflow.mdx` | Shipped |
| - | - | Symfony recipe day-to-day workflow | `docs/guides/recipes/symfony-workflow.mdx` | Shipped |
| - | - | Symfony Messenger workers on Postgres | `docs/guides/recipes/symfony-messenger.mdx` | Shipped |
| - | - | Laravel recipe day-to-day workflow | `docs/guides/recipes/laravel-workflow.mdx` | Shipped |
| - | - | Laravel Reverb websockets behind the proxy | `docs/guides/recipes/laravel-reverb.mdx` | Shipped |
| - | - | Laravel Horizon queues on Redis | `docs/guides/recipes/laravel-horizon.mdx` | Shipped |
| - | - | Laravel Vite HMR through the proxy | `docs/guides/recipes/laravel-vite.mdx` | Shipped |
| - | - | Laravel tests on SQLite in memory, off the dev database | `docs/guides/recipes/laravel-testing.mdx` | Shipped |
| - | - | Statamic site on the Laravel recipe | `docs/guides/recipes/statamic-workflow.mdx` | Shipped |
| - | - | SvelteKit recipe day-to-day workflow | `docs/guides/recipes/sveltekit-workflow.mdx` | Shipped |
| - | - | Next.js recipe day-to-day workflow | `docs/guides/recipes/nextjs-workflow.mdx` | Shipped |
| - | - | Node API recipe day-to-day workflow | `docs/guides/recipes/node-api-workflow.mdx` | Shipped |
| - | - | Eleventy recipe day-to-day workflow | `docs/guides/recipes/eleventy-workflow.mdx` | Shipped |
| - | - | Hugo recipe day-to-day workflow | `docs/guides/recipes/hugo-workflow.mdx` | Shipped |
| - | - | Jekyll recipe day-to-day workflow | `docs/guides/recipes/jekyll-workflow.mdx` | Shipped |
| - | - | Backdrop recipe day-to-day workflow | `docs/guides/recipes/backdrop-workflow.mdx` | Shipped |
| - | - | WordPress recipe day-to-day workflow | `docs/guides/recipes/wordpress-workflow.mdx` | Shipped |
| - | - | WordPress Vite HMR with a Node service | `docs/guides/recipes/wordpress-vite.mdx` | Shipped |
| - | - | WordPress multisite network on subdomains | `docs/guides/recipes/wordpress-multisite.mdx` | Shipped |
| - | - | Bedrock WordPress site with Composer, wp-packages, Pest, and Pint | `docs/guides/recipes/wordpress-bedrock.mdx` | Shipped |
| - | - | WordPress plugin or theme checkout: site in a volume, plugin PHPUnit | `docs/guides/recipes/wordpress-plugin-workflow.mdx` | Shipped |
| - | - | Scaffold Drupal 11 or 12 and install a site with Drush | `docs/guides/recipes/drupal-workflow.mdx` | Shipped |
| - | - | Drupal CMS recipe day-to-day workflow | `docs/guides/recipes/drupal-cms-workflow.mdx` | Shipped |
| - | - | Drupal contrib recipe for module, theme, and profile repos | `docs/guides/recipes/drupal-contrib-workflow.mdx` | Shipped |
| - | - | Joomla recipe day-to-day workflow | `docs/guides/recipes/joomla-workflow.mdx` | Shipped |
| - | - | Craft CMS recipe: install, plugins, and database | `docs/guides/recipes/craft-workflow.mdx` | Shipped |
| - | - | TYPO3 site on the LAMP recipe | `docs/guides/recipes/typo3-workflow.mdx` | Shipped |
| L3-PARITY-03 | US-566 | rabbitmq service type | `docs/guides/services/rabbitmq.mdx` | Shipped |
| L3-PARITY-03 | US-566 | MinIO BYO image/build, API and console listeners | `docs/guides/services/minio.mdx` | Shipped |
| L3-PARITY-03 | US-566 | localstack service type | `docs/guides/services/localstack.mdx` | Shipped |
| L3-PARITY-03 | US-567 | app-scoped mailpit and deprecated mailhog | `docs/guides/services/mailpit.mdx` | Shipped |
| L3-PARITY-03 | US-568 | tomcat service type | `docs/guides/services/tomcat.mdx` | Shipped |
| L3-PARITY-03 | US-568 | varnish service type | `docs/guides/services/varnish.mdx` | Shipped |
| L3-PARITY-03 | US-569 | dotnet service type | `docs/guides/services/dotnet.mdx` | Shipped |
| L3-PARITY-03 | US-569 | mssql service type | `docs/guides/services/mssql.mdx` | Shipped |
| L3-PARITY-03 | US-569 | phpmyadmin service type | `docs/guides/services/phpmyadmin.mdx` | Shipped |
| L3-PARITY-05 | US-575 | Recipe composition (extends) | `docs/guides/recipes/extending-recipes.mdx` | Shipped |
| L3-PARITY-06 | US-579 | database import, export, snapshot, restore, and reset | `docs/guides/tooling/db-import-export.mdx` | Shipped |
| - | - | Keep database credentials in sync | `docs/guides/tooling/db-creds-apply.mdx` | Shipped |
| - | - | SQLite file target for db import, export, snapshot, restore, and reset | `docs/guides/tooling/sqlite-database.mdx` | Shipped |
| - | - | orphaned native snapshot inspection and standalone record removal (`meta:snapshots:gc`, `meta:snapshots:forget`) | `docs/guides/tooling/db-import-export.mdx` | Shipped |
| - | - | streaming dumps through stdout and stdin (`db:export -`, `db:import -`, `db:seed -`) | `docs/guides/tooling/db-import-export.mdx` | Shipped |
| - | - | resolve relative dump and snapshot source paths from the invocation directory | `docs/guides/tooling/db-import-export.mdx` | Shipped |
| - | - | git worktree apps (`app:worktree:*`, `runtime.worktrees`): create, adopt, list, seed, and guarded removal | `docs/guides/tooling/git-worktrees.mdx` | Shipped |
| - | - | app checkpoints (`app:checkpoint:*`): capture, list, restore, remove, and prune every data store together | `docs/guides/tooling/app-checkpoints.mdx` | Shipped |
| L3-PARITY-07 | US-580 | app plan cache refresh | `docs/guides/cli/cache-refresh.mdx` | Shipped |
| L3-PARITY-07 | US-580 | CLI verbosity, renderer modes, and debug output | `docs/guides/cli/verbosity-and-debug.mdx` | Shipped |
| IR-GAPS-01 | US-618D1 | service-scoped rebuild and info | `docs/guides/landofile/lando3-transition-options.mdx` | Shipped |
| IR-GAPS-01 | US-618D3 | bounded global environment and label defaults for user apps | `docs/guides/landofile/lando3-transition-options.mdx` | Shipped |
| IR-GAPS-01 | US-642 | router file-watcher diagnostics | `docs/guides/global/doctor-walkthrough.mdx` | Shipped |
| - | - | route shorthand, numeric route-declared listeners, and route filters | `docs/guides/proxy/route-shorthand.mdx` | Shipped |
| - | - | per-step build users for artifact and app build steps | `docs/guides/services/build-steps.mdx` | Shipped |
| - | - | home persistence and host reachability | `docs/guides/services/home-and-host.mdx` | Shipped |
| - | - | project user, app-file ownership, execution identity, and platform limits | `docs/guides/services/file-ownership.mdx` | Shipped |
| - | - | service locale via build step and `LANG` | `docs/guides/services/locale.mdx` | Shipped |
| - | - | router enablement, endpoint-aware URL scans, scanner overrides, and `lando check` | `docs/guides/services/router-and-scanner.mdx` | Shipped |
| - | - | unmatched proxy host diagnostic pages | `docs/guides/subsystems/proxy-traefik.mdx` | Shipped |
| - | - | host SSH agent forwarding for 1Password and YubiKey keys | `docs/guides/subsystems/ssh-host-agent.mdx` | Shipped |
| - | - | secret stores: env and 1Password `${secret:...}` references, masking, and credentials in git | `docs/guides/config/secret-stores.mdx` | Shipped |
| - | - | secret files: give a service a secret as a file | `docs/guides/config/secret-files.mdx` | Shipped |
| - | - | build secrets: use a secret in an image build | `docs/guides/config/build-secrets.mdx` | Shipped |
| - | - | secrets in tooling commands, event steps, and var commands | `docs/guides/config/secrets-in-commands.mdx` | Shipped |
| - | - | project approval: what asks before a project uses your computer, `lando app:trust`, and `--trust-project` | `docs/guides/config/project-approval.mdx` | Shipped |
| n/a | n/a | sign commits with the host gpg-agent | `docs/guides/subsystems/gpg-agent.mdx` | Shipped |
| - | - | Typesense via Compose passthrough | `docs/guides/services/typesense.mdx` | Shipped |
| - | - | FrankenPHP via Compose passthrough | `docs/guides/services/frankenphp.mdx` | Shipped |
| - | - | Magento Open Source (Mage-OS) on PHP, MariaDB, and OpenSearch | `docs/guides/services/magento.mdx` | Shipped |
| - | - | Solr 10 on the typed solr service | `docs/guides/services/solr10.mdx` | Shipped |
| - | - | host project commands from `.lando/scripts/*.bun.sh` Bun Shell scripts | `docs/guides/tooling/bun-shell-scripts.mdx` | Shipped |
| - | - | independent health/readiness authoring, host/user probes, disabling, and pre-action validation | `docs/guides/services/wait-for-your-app.mdx` | Shipped |
| - | - | park a service: `lando start --park` and tooling `whenStopped: park` | `docs/guides/services/park-a-service.mdx` | Shipped |
| - | - | local LLM with Ollama via Compose passthrough | `docs/guides/services/ollama.mdx` | Shipped |
| - | - | profile PHP requests and scripts with `xhprof:`, an `xhgui` service, and `lando xhprof` | `docs/guides/tooling/xhprof-xhgui.mdx` | Shipped |
| - | - | SSH server service for IDEs, rsync, and sftp | `docs/guides/tooling/ssh-server.mdx` | Shipped |
| - | - | Adminer service for Postgres, MySQL, MariaDB, and SQLite | `docs/guides/services/adminer.mdx` | Shipped |
| - | - | Virtual X display in a browser tab | `docs/guides/services/desktop.mdx` | Shipped |
| - | - | Keycloak OpenID Connect login server via Compose passthrough | `docs/guides/services/keycloak.mdx` | Shipped |
| - | - | stream a production Drupal database into Lando, sanitize it, check custom tables and mail, log in with a one-time link, and repeat it with a tooling task | `docs/guides/recipes/drupal-production-copy.mdx` | Shipped |
| - | - | tooling flags and args that ask for a missing value on a terminal | `docs/guides/tooling/flags-and-args.mdx` | Shipped |
| - | - | deploy PHP apps with Deployer v8, local sshd rehearsal, atomic releases, and rollback | `docs/guides/tooling/php-deployer.mdx` | Shipped |
| - | - | Storybook in its own Node service beside a Next.js app, with its own route and a static build | `docs/guides/services/node-storybook.mdx` | Shipped |
