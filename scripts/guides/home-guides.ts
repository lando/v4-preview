import type { HomeGuideEntry } from "./home-guide-registry.ts";

/**
 * Add a source only if a scenario in its home guide exercises it. Each path
 * or glob must match a Git-visible file.
 *
 * Exception: app-lifecycle.mdx documents data-helper reclamation but does not
 * test it. The map records ownership, not proof of reclamation.
 *
 * Unmapped sources:
 * - Global Mailpit: `global:list` covers it in install-and-bundled-services.mdx,
 *   not in the app-level Mailpit guide.
 * - Apache TLS, MSSQL healthcheck, Nginx config and RabbitMQ probes: the
 *   service guides do not check the listener, healthcheck, config or readiness.
 * - `lando run --help`: covers the command spec, not the operation or input parser.
 * - 1Password: the guide inspects config without accessing the store.
 * - `lando shell`: the guide runs `lando config`.
 * - The GitHub Actions scheduler, hashFiles, and action-source modules and
 *   `sqlite-recovery-failure.ts`: no guide scenario exercises them.
 *
 * Shared sources without a single home:
 * scratch start, stop, destroy, and logs command specs; core/src/cli/commands/scratch.ts;
 * engine/src/scratch-app/owned-cleanup.ts, destroy.ts, identity.ts, landofile.ts,
 * lifecycle-lock.ts, plan.ts, registry.ts, scanner.ts, service.ts, and
 * teardown-evidence.ts; the remaining plugins/service-lando/src/services/php-*.ts files;
 * logs-input.ts; the remaining plugins/proxy-traefik sources; plugins/ca-mkcert, plugins/renderer-lando,
 * plugins/ssh-agent, plugins/lando3, and plugins/notify-lando; the remaining
 * engine/src/operations files, engine/src/planner, landofile/src; and bundled recipe sources.
 */
export const HOME_GUIDES: readonly HomeGuideEntry[] = [
  {
    feature: "app-primary-service",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: ["engine/src/planner/primary-service.ts"],
  },
  {
    feature: "build-image-key",
    guide: "docs/guides/services/build-steps.mdx",
    sources: ["engine/src/services/build-key.ts"],
  },
  {
    feature: "bun-shell-front-matter",
    guide: "docs/guides/tooling/bun-shell-scripts.mdx",
    sources: ["engine/src/operations/app-config-lint-scripts.ts", "landofile/src/bun-sh-frontmatter.ts"],
  },
  {
    feature: "cli-cache-refresh",
    guide: "docs/guides/cli/cache-refresh.mdx",
    sources: ["core/src/cli/command-specs/app/cache/refresh.ts"],
  },
  {
    feature: "cli-config-explain",
    guide: "docs/guides/landofile/config-explain.mdx",
    sources: ["core/src/cli/command-specs/app/config/explain.ts"],
  },
  {
    feature: "cli-config-lint",
    guide: "docs/guides/landofile/config-lint.mdx",
    sources: ["core/src/cli/command-specs/app/config/lint.ts"],
  },
  {
    feature: "cli-config-migrate",
    guide: "docs/guides/recipes/migrating-recipes.mdx",
    sources: ["core/src/cli/command-specs/app/config/migrate.ts"],
  },
  {
    feature: "cli-config-translate",
    guide: "docs/guides/landofile/config-translate.mdx",
    sources: ["core/src/cli/command-specs/app/config/translate.ts"],
  },
  {
    feature: "cli-exec",
    guide: "docs/guides/cli/exec.mdx",
    sources: ["core/src/cli/command-specs/app/exec.ts"],
  },
  {
    feature: "cli-logs",
    guide: "docs/guides/cli/service-logs.mdx",
    sources: ["core/src/cli/command-specs/app/logs.ts"],
  },
  {
    feature: "cli-mcp",
    guide: "docs/guides/agent-native/mcp.mdx",
    sources: ["core/src/cli/command-specs/meta/mcp.ts"],
  },
  {
    feature: "cli-poweroff",
    guide: "docs/guides/cli/poweroff.mdx",
    sources: ["core/src/cli/command-specs/apps/poweroff.ts"],
  },
  {
    feature: "cli-sources-gc",
    guide: "docs/guides/cli/sources-gc.mdx",
    sources: ["core/src/cli/command-specs/meta/sources/gc.ts"],
  },
  {
    feature: "cli-ssh",
    guide: "docs/guides/cli/ssh.mdx",
    sources: ["core/src/cli/command-specs/app/ssh.ts"],
  },
  {
    feature: "color-selection",
    guide: "docs/guides/cli/verbosity-and-debug.mdx",
    sources: ["core/src/cli/color-selection.ts", "renderer/src/color.ts", "core/src/cli/help-style.ts"],
  },
  {
    feature: "config-lint-system-database",
    guide: "docs/guides/tooling/db-creds-apply.mdx",
    sources: ["engine/src/operations/system-database-lint.ts"],
  },
  {
    feature: "data-helper-reclaim",
    guide: "docs/guides/tutorial/app-lifecycle.mdx",
    sources: [
      "container-runtime/src/ephemeral-data-helpers.ts",
      "container-runtime/src/helper-owner.ts",
      "container-runtime/src/stale-data-helpers.ts",
    ],
  },
  {
    feature: "db-commands",
    guide: "docs/guides/tooling/db-import-export.mdx",
    sources: [
      "plugins/sql/src/commands/export.ts",
      "plugins/sql/src/commands/import.ts",
      "plugins/sql/src/commands/prune.ts",
      "plugins/sql/src/commands/reset.ts",
      "plugins/sql/src/commands/restore.ts",
      "plugins/sql/src/commands/snapshot.ts",
      "plugins/sql/src/commands/snapshots.ts",
      "core/src/cli/command-specs/meta/snapshots/gc.ts",
      "plugins/sql/src/recovery.ts",
      "plugins/sql/src/recovery-target.ts",
      "plugins/sql/src/recovery-adoption.ts",
    ],
  },
  {
    feature: "db-creds-apply",
    guide: "docs/guides/tooling/db-creds-apply.mdx",
    sources: ["plugins/sql/src/commands/creds-apply.ts", "plugins/sql/src/admin-password.ts"],
  },
  {
    feature: "db-sqlite",
    guide: "docs/guides/tooling/sqlite-database.mdx",
    sources: [
      "plugins/sql/src/sqlite-archive.ts",
      "plugins/sql/src/sqlite-command-preparation.ts",
      "plugins/sql/src/sqlite-dump.ts",
      "plugins/sql/src/sqlite-execute.ts",
      "plugins/sql/src/sqlite-export-destination.ts",
      "plugins/sql/src/sqlite-header.ts",
      "plugins/sql/src/sqlite-helper-files.ts",
      "plugins/sql/src/sqlite-helper-run.ts",
      "plugins/sql/src/sqlite-helper.ts",
      "plugins/sql/src/sqlite-import-payload.ts",
      "plugins/sql/src/sqlite-integrity.ts",
      "plugins/sql/src/sqlite-mount.ts",
      "plugins/sql/src/sqlite-mutation-control.ts",
      "plugins/sql/src/sqlite-mutation.ts",
      "plugins/sql/src/sqlite-path.ts",
      "plugins/sql/src/sqlite-retention.ts",
      "plugins/sql/src/sqlite-snapshot-capture.ts",
      "plugins/sql/src/sqlite-snapshot-transfer.ts",
      "plugins/sql/src/sqlite-snapshot.ts",
      "plugins/sql/src/sqlite-suspension.ts",
      "plugins/sql/src/applied-sqlite.ts",
    ],
  },
  {
    feature: "docker-endpoint-selection",
    guide: "docs/guides/setup/provider-selection.mdx",
    sources: [
      "plugins/provider-docker/src/docker-endpoint.ts",
      "plugins/provider-docker/src/docker-endpoint-check.ts",
    ],
  },
  {
    feature: "doctor-unused-volumes",
    guide: "docs/guides/subsystems/doctor-walkthrough.mdx",
    sources: ["core/src/cli/commands/doctor-unused-volumes.ts"],
  },
  {
    feature: "expressions",
    guide: "docs/guides/landofile/expressions.mdx",
    sources: [
      "landofile/src/plan-time-template-issues.ts",
      "sdk/src/expressions/admission.ts",
      "sdk/src/expressions/cause-text.ts",
      "sdk/src/expressions/parser.ts",
      "sdk/src/expressions/string-escape.ts",
      "sdk/src/expressions/tag-scanner.ts",
    ],
  },
  {
    feature: "framework-env-shadow",
    guide: "docs/guides/recipes/django-workflow.mdx",
    sources: ["engine/src/operations/framework-env-shadow.ts"],
  },
  {
    feature: "github-actions-inspection",
    guide: "docs/guides/plugins/github-actions-inspection.mdx",
    sources: [
      "plugins/github-actions/src/acquisition.ts",
      "plugins/github-actions/src/bounded-read.ts",
      "plugins/github-actions/src/command.ts",
      "plugins/github-actions/src/diagnostics.ts",
      "plugins/github-actions/src/errors.ts",
      "plugins/github-actions/src/inspect.ts",
      "plugins/github-actions/src/language/errors.ts",
      "plugins/github-actions/src/language/parse.ts",
      "plugins/github-actions/src/language/preflight.ts",
      "plugins/github-actions/src/language/yaml-reader.ts",
      "plugins/github-actions/src/inspection-schema.ts",
      "plugins/github-actions/src/inventory.ts",
      "plugins/github-actions/src/list.ts",
      "plugins/github-actions/src/operations.ts",
      "plugins/github-actions/src/preflight.ts",
      "plugins/github-actions/src/projection.ts",
      "plugins/github-actions/src/render.ts",
      "plugins/github-actions/src/schema.ts",
      "plugins/github-actions/src/source-context.ts",
    ],
  },
  {
    feature: "github-actions-planning",
    guide: "docs/guides/plugins/github-actions-planning.mdx",
    sources: [
      "plugins/github-actions/src/contexts/depends.ts",
      "plugins/github-actions/src/contexts/evaluate.ts",
      "plugins/github-actions/src/contexts/facts.ts",
      "plugins/github-actions/src/contexts/index.ts",
      "plugins/github-actions/src/contexts/needs.ts",
      "plugins/github-actions/src/contexts/references.ts",
      "plugins/github-actions/src/contexts/status.ts",
      "plugins/github-actions/src/events/filter-pattern.ts",
      "plugins/github-actions/src/events/index.ts",
      "plugins/github-actions/src/events/inputs.ts",
      "plugins/github-actions/src/git-changes-error.ts",
      "plugins/github-actions/src/git-changes.ts",
      "plugins/github-actions/src/git-comparison.ts",
      "plugins/github-actions/src/language/expressions.ts",
      "plugins/github-actions/src/language/partial.ts",
      "plugins/github-actions/src/language/template.ts",
      "plugins/github-actions/src/language/truth.ts",
      "plugins/github-actions/src/plan-admission.ts",
      "plugins/github-actions/src/plan-assume.ts",
      "plugins/github-actions/src/plan-command.ts",
      "plugins/github-actions/src/plan-errors.ts",
      "plugins/github-actions/src/plan-filter.ts",
      "plugins/github-actions/src/plan-payload.ts",
      "plugins/github-actions/src/plan-render.ts",
      "plugins/github-actions/src/plan-report.ts",
      "plugins/github-actions/src/plan-schema.ts",
      "plugins/github-actions/src/plan.ts",
      "plugins/github-actions/src/planning/errors.ts",
      "plugins/github-actions/src/planning/events.ts",
      "plugins/github-actions/src/planning/graph.ts",
      "plugins/github-actions/src/planning/intent.ts",
      "plugins/github-actions/src/planning/job-evaluation.ts",
      "plugins/github-actions/src/planning/job-fields.ts",
      "plugins/github-actions/src/planning/matrix.ts",
      "plugins/github-actions/src/planning/provenance.ts",
      "plugins/github-actions/src/planning/registry.ts",
    ],
  },
  {
    feature: "global-command-aliases",
    guide: "docs/guides/tooling/defaults-and-aliases.mdx",
    sources: [
      "core/src/cli/config-cli-globals.ts",
      "engine/src/commands/alias-policy.ts",
      "engine/src/commands/global-alias-policy.ts",
    ],
  },
  {
    feature: "global-config-file",
    guide: "docs/guides/config/global-config.mdx",
    sources: [
      "paths/src/yaml-min.ts",
      "paths/src/yaml-keys.ts",
      "paths/src/config-sources.ts",
      "engine/src/config/config-file-error.ts",
      "paths/src/overlay.ts",
      "engine/src/config/global-config.ts",
      "engine/src/config/global-config-aliases.ts",
      "engine/src/config/global-config-warnings.ts",
      "engine/src/operations/config.ts",
    ],
  },
  {
    feature: "landofile-author-packages",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: ["landofile/src/author-modules.ts", "landofile/src/ts-loader.ts"],
  },
  {
    feature: "landofile-config-edit-regions",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: [
      "engine/src/config-write/unsupported-edit.ts",
      "engine/src/config-write/yaml-lines.ts",
      "engine/src/config-write/yaml-locate.ts",
    ],
  },
  {
    feature: "landofile-config-writes",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: [
      "engine/src/operations/app-config-write.ts",
      "engine/src/config-write/app-config-file.ts",
      "engine/src/config-write/mutation.ts",
      "engine/src/config-write/publish.ts",
    ],
  },
  {
    feature: "landofile-duplicate-keys",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: ["sdk/src/landofile/mapping-entry.ts", "sdk/src/landofile/parse-diagnostic.ts"],
  },
  {
    feature: "landofile-scalar-rules",
    guide: "docs/guides/landofile/your-landofile.mdx",
    sources: ["sdk/src/yaml/scalar-codec.ts"],
  },
  {
    feature: "landofile-template-render",
    guide: "docs/guides/landofile/template-engines.mdx",
    sources: ["landofile/src/template-render.ts"],
  },
  {
    feature: "macos-loopback-forwarder-inspection",
    guide: "docs/guides/subsystems/proxy-traefik.mdx",
    sources: [
      "plugins/proxy-traefik/src/doctor-loopback-forwarder.ts",
      "plugins/proxy-traefik/src/loopback-forwarder-host.ts",
      "plugins/proxy-traefik/src/loopback-forwarder-plan.ts",
      "plugins/proxy-traefik/src/loopback-forwarder-plist.ts",
      "plugins/proxy-traefik/src/loopback-forwarder-readiness.ts",
      "plugins/proxy-traefik/src/loopback-forwarder-script.ts",
    ],
  },
  {
    feature: "php-settings",
    guide: "docs/guides/services/php-settings.mdx",
    sources: [
      "plugins/service-lando/src/services/php-settings.ts",
      "sdk/src/schema/settings.ts",
      "sdk/src/settings/index.ts",
      "sdk/src/settings/php-ini.ts",
      "sdk/src/settings/render.ts",
    ],
  },
  {
    feature: "php-upload-limits",
    guide: "docs/guides/services/php-upload-limits.mdx",
    sources: ["plugins/service-lando/src/services/php-baseline.ts"],
  },
  {
    feature: "php-xdebug",
    guide: "docs/guides/tooling/xdebug-phpstorm.mdx",
    sources: ["plugins/service-lando/src/services/php-xdebug.ts"],
  },
  {
    feature: "phpunit-env-shadow",
    guide: "docs/guides/recipes/laravel-testing.mdx",
    sources: ["engine/src/operations/phpunit-env-shadow.ts"],
  },
  {
    feature: "plugin-add-trust",
    guide: "docs/guides/plugins/install-from-npm.mdx",
    sources: ["core/src/cli/command-specs/meta/plugin/add.ts", "core/src/cli/commands/plugin-add-trust.ts"],
  },
  {
    feature: "post-start-url-scan",
    guide: "docs/guides/services/router-and-scanner.mdx",
    sources: [
      "engine/src/operations/check.ts",
      "core/src/cli/command-specs/app/check.ts",
      "core/src/cli/commands/check.ts",
      "engine/src/operations/post-start-scan.ts",
      "engine/src/operations/post-start-scan-outcome.ts",
      "engine/src/operations/scan-app-urls.ts",
      "engine/src/subsystems/scanner/classify.ts",
      "engine/src/subsystems/scanner/connection-targets.ts",
      "engine/src/subsystems/scanner/live.ts",
      "engine/src/subsystems/scanner/redactor.ts",
      "engine/src/subsystems/scanner/scan-target.ts",
    ],
  },
  {
    feature: "project-agent-skills",
    guide: "docs/guides/agent-native/project-skills.mdx",
    sources: [
      "core/src/cli/command-specs/app/agent/skills/*.ts",
      "core/src/cli/commands/agent-skills.ts",
      "engine/src/operations/agent-skills.ts",
      "engine/src/operations/agent-skills-pack.ts",
    ],
  },
  {
    feature: "rails-database-env",
    guide: "docs/guides/recipes/rails-testing.mdx",
    sources: ["engine/src/operations/rails-database-env.ts"],
  },
  {
    feature: "recipe-compiled-serialization",
    guide: "docs/guides/recipes/remote-sources.mdx",
    sources: [
      "core/src/recipes/compiled-decomposer.ts",
      "core/src/recipes/compile-diagnostics.ts",
      "core/src/recipes/compiled-source.ts",
      "core/src/recipes/support-files.ts",
      "core/src/recipes/acquire.ts",
      "sdk/src/schema/recipe-source-compiler.ts",
      "sdk/src/schema/recipe-source-layers.ts",
      "landofile/src/expression-source.ts",
      "landofile/src/serializer.ts",
    ],
  },
  {
    feature: "recipe-composition",
    guide: "docs/guides/recipes/extending-recipes.mdx",
    sources: ["core/src/recipes/manifest/flatten.ts", "core/src/recipes/manifest/merge.ts"],
  },
  {
    feature: "router-file-watcher-diagnostics",
    guide: "docs/guides/global/doctor-walkthrough.mdx",
    sources: [
      "plugins/proxy-traefik/src/doctor-watcher.ts",
      "plugins/proxy-traefik/src/watcher-diagnostics.ts",
    ],
  },
  {
    feature: "schedule",
    guide: "docs/guides/services/schedule.mdx",
    sources: [
      "plugins/schedule/src/**/*.ts",
      "core/container-helper/schedule_cron.go",
      "core/container-helper/schedule_cron_next.go",
      "core/container-helper/schedule_launch_linux.go",
      "core/container-helper/schedule_plan.go",
      "core/container-helper/schedule_record_linux.go",
      "core/container-helper/schedule_run_linux.go",
      "core/container-helper/schedule_serve_linux.go",
      "core/container-helper/schedule_serve_manual_linux.go",
      "core/container-helper/schedule_serve_runs_linux.go",
      "core/container-helper/schedule_socket_linux.go",
      "core/container-helper/schedule_state_linux.go",
      "core/container-helper/schedule_table_linux.go",
      "core/container-helper/schedule_tail.go",
      "core/container-helper/schedule_zone.go",
    ],
  },
  {
    feature: "scratch-activation",
    guide: "docs/guides/scratch/scratch-from-recipe.mdx",
    sources: [
      "core/src/runtime/scratch-init-port.ts",
      "engine/src/scratch-app/acquisition.ts",
      "engine/src/scratch-app/startup.ts",
    ],
  },
  {
    feature: "scratch-fork",
    guide: "docs/guides/scratch/fork-existing-app.mdx",
    sources: [
      "engine/src/scratch-app/fork-author-dependencies.ts",
      "engine/src/scratch-app/fork-author-layout.ts",
      "engine/src/scratch-app/fork-copy.ts",
      "engine/src/scratch-app/fork-copy-warning.ts",
      "engine/src/scratch-app/fork-input-exclusions.ts",
      "engine/src/scratch-app/fork-policy.ts",
      "engine/src/scratch-app/fork-source.ts",
    ],
  },
  {
    feature: "scratch-gc",
    guide: "docs/guides/scratch/scratch-gc.mdx",
    sources: [
      "engine/src/scratch-app/gc.ts",
      "engine/src/scratch-app/gc-candidates.ts",
      "core/src/cli/command-specs/apps/scratch/gc.ts",
    ],
  },
  {
    feature: "scratch-list-info",
    guide: "docs/guides/scratch/list-and-info.mdx",
    sources: [
      "core/src/cli/command-specs/apps/scratch/list.ts",
      "core/src/cli/command-specs/apps/scratch/info.ts",
      "engine/src/scratch-app/reference.ts",
    ],
  },
  {
    feature: "scratch-mounts-hostnames",
    guide: "docs/guides/scratch/mount-and-share-flags.mdx",
    sources: [
      "core/src/cli/command-specs/apps/scratch/start.ts",
      "engine/src/scratch-app/hostnames.ts",
      "engine/src/scratch-app/isolation-options.ts",
      "engine/src/scratch-app/mount-isolation.ts",
    ],
  },
  {
    feature: "scratch-run",
    guide: "docs/guides/scratch/disposable-tool-runner.mdx",
    sources: ["core/src/cli/command-specs/apps/scratch/run.ts"],
  },
  {
    feature: "secret-literal-lint",
    guide: "docs/guides/config/secret-stores.mdx",
    sources: ["landofile/src/lint-secret-literals.ts"],
  },
  {
    feature: "service-adminer",
    guide: "docs/guides/services/adminer.mdx",
    sources: ["plugins/service-lando/src/services/adminer.ts"],
  },
  {
    feature: "service-apache",
    guide: "docs/guides/services/apache.mdx",
    sources: ["plugins/service-lando/src/services/apache.ts"],
  },
  {
    feature: "service-compose",
    guide: "docs/guides/services/compose-passthrough.mdx",
    sources: ["plugins/service-lando/src/services/compose.ts"],
  },
  {
    feature: "service-dotenv",
    guide: "docs/guides/services/dotenv-files.mdx",
    sources: [
      "engine/src/lifecycle/dotenv-files.ts",
      "engine/src/operations/dotenv-warning.ts",
      "engine/src/planner/dotenv.ts",
      "sdk/src/schema/dotenv.ts",
      "sdk/src/schema/dotenv-plan.ts",
    ],
  },
  {
    feature: "service-dotnet",
    guide: "docs/guides/services/dotnet.mdx",
    sources: ["plugins/service-lando/src/services/dotnet.ts"],
  },
  {
    feature: "service-elasticsearch",
    guide: "docs/guides/services/elasticsearch.mdx",
    sources: ["plugins/service-lando/src/services/elasticsearch.ts"],
  },
  {
    feature: "service-go",
    guide: "docs/guides/services/go.mdx",
    sources: ["plugins/service-lando/src/services/go.ts"],
  },
  {
    feature: "service-localstack",
    guide: "docs/guides/services/localstack.mdx",
    sources: ["plugins/service-lando/src/services/localstack.ts"],
  },
  {
    feature: "service-mailpit",
    guide: "docs/guides/services/mailpit.mdx",
    sources: [
      "plugins/service-lando/src/services/mailpit.ts",
      "plugins/service-lando/src/services/mailhog.ts",
      "plugins/service-lando/src/app-features/mailpit.ts",
      "plugins/service-lando/src/mailpit-constants.ts",
    ],
  },
  {
    feature: "service-mariadb",
    guide: "docs/guides/services/mariadb.mdx",
    sources: ["plugins/service-lando/src/services/mariadb.ts"],
  },
  {
    feature: "service-meilisearch",
    guide: "docs/guides/services/meilisearch.mdx",
    sources: ["plugins/service-lando/src/services/meilisearch.ts"],
  },
  {
    feature: "service-memcached",
    guide: "docs/guides/services/memcached.mdx",
    sources: ["plugins/service-lando/src/services/memcached.ts"],
  },
  {
    feature: "service-minio",
    guide: "docs/guides/services/minio.mdx",
    sources: ["plugins/service-lando/src/services/minio.ts"],
  },
  {
    feature: "service-mongodb",
    guide: "docs/guides/services/mongodb.mdx",
    sources: [
      "plugins/service-lando/src/services/mongodb.ts",
      "plugins/service-lando/src/services/mongodb-probes.ts",
    ],
  },
  {
    feature: "service-mssql",
    guide: "docs/guides/services/mssql.mdx",
    sources: ["plugins/service-lando/src/services/mssql.ts"],
  },
  {
    feature: "service-mysql",
    guide: "docs/guides/services/mysql.mdx",
    sources: ["plugins/service-lando/src/services/mysql.ts"],
  },
  {
    feature: "service-nginx",
    guide: "docs/guides/services/nginx.mdx",
    sources: ["plugins/service-lando/src/services/nginx.ts"],
  },
  {
    feature: "service-node",
    guide: "docs/guides/services/node.mdx",
    sources: [
      "plugins/service-lando/src/services/node.ts",
      "plugins/service-lando/src/services/node-feature.ts",
      "plugins/service-lando/src/services/node-inference.ts",
      "plugins/service-lando/src/services/node-package-cache.ts",
      "plugins/service-lando/src/services/node-package-manager.ts",
      "plugins/service-lando/src/services/node-package-manager-declaration.ts",
      "plugins/service-lando/src/services/node-package-manager-install.ts",
      "plugins/service-lando/src/services/node-package-manager-spec.ts",
      "plugins/service-lando/src/services/node-service-launchers.ts",
      "plugins/service-lando/src/services/node-tooling.ts",
      "plugins/service-lando/src/services/node-versions.ts",
      "plugins/service-lando/src/services/node-yarn-linker.ts",
    ],
  },
  {
    feature: "service-opensearch",
    guide: "docs/guides/services/opensearch.mdx",
    sources: ["plugins/service-lando/src/services/opensearch.ts"],
  },
  {
    feature: "service-php",
    guide: "docs/guides/services/php.mdx",
    sources: ["plugins/service-lando/src/services/php.ts"],
  },
  {
    feature: "service-phpmyadmin",
    guide: "docs/guides/services/phpmyadmin.mdx",
    sources: ["plugins/service-lando/src/services/phpmyadmin.ts"],
  },
  {
    feature: "service-postgres",
    guide: "docs/guides/services/postgres.mdx",
    sources: ["plugins/service-lando/src/services/postgres.ts"],
  },
  {
    feature: "service-python",
    guide: "docs/guides/services/python.mdx",
    sources: [
      "plugins/service-lando/src/services/python.ts",
      "plugins/service-lando/src/services/python-dependency-environment.ts",
      "plugins/service-lando/src/services/python-local-launcher.ts",
    ],
  },
  {
    feature: "service-rabbitmq",
    guide: "docs/guides/services/rabbitmq.mdx",
    sources: ["plugins/service-lando/src/services/rabbitmq.ts"],
  },
  {
    feature: "service-redis",
    guide: "docs/guides/services/redis.mdx",
    sources: ["plugins/service-lando/src/services/redis.ts"],
  },
  {
    feature: "service-ruby",
    guide: "docs/guides/services/ruby.mdx",
    sources: [
      "plugins/service-lando/src/services/ruby.ts",
      "plugins/service-lando/src/services/ruby-local-launcher.ts",
    ],
  },
  {
    feature: "service-solr",
    guide: "docs/guides/services/solr.mdx",
    sources: ["plugins/service-lando/src/services/solr.ts"],
  },
  {
    feature: "service-static",
    guide: "docs/guides/services/static.mdx",
    sources: ["plugins/service-lando/src/services/static.ts"],
  },
  {
    feature: "service-stop-order",
    guide: "docs/guides/tutorial/app-lifecycle.mdx",
    sources: ["container-runtime/src/service-stop-schedule.ts"],
  },
  {
    feature: "service-stop-signals",
    guide: "docs/guides/services/stop-cleanly.mdx",
    sources: [
      "container-runtime/src/command-supervision.ts",
      "container-runtime/src/stop-signal.ts",
      "engine/src/planner/command-supervision.ts",
      "core/container-helper/service_run_args_linux.go",
      "core/container-helper/service_run_linux.go",
      "core/container-helper/service_run_shutdown_linux.go",
    ],
  },
  {
    feature: "service-tomcat",
    guide: "docs/guides/services/tomcat.mdx",
    sources: ["plugins/service-lando/src/services/tomcat.ts"],
  },
  {
    feature: "service-valkey",
    guide: "docs/guides/services/valkey.mdx",
    sources: ["plugins/service-lando/src/services/valkey.ts"],
  },
  {
    feature: "service-varnish",
    guide: "docs/guides/services/varnish.mdx",
    sources: ["plugins/service-lando/src/services/varnish.ts"],
  },
  {
    feature: "storage-list",
    guide: "docs/guides/cli/storage.mdx",
    sources: [
      "engine/src/operations/storage-list.ts",
      "core/src/cli/commands/storage.ts",
      "core/src/cli/command-specs/app/storage/list.ts",
      "container-runtime/src/planned-volume-proof.ts",
    ],
  },
  {
    feature: "storage-prune",
    guide: "docs/guides/cli/storage.mdx",
    sources: [
      "engine/src/operations/storage-prune.ts",
      "engine/src/operations/storage-prune-observe.ts",
      "engine/src/operations/storage-prune-recheck.ts",
      "engine/src/operations/storage-prune-target.ts",
      "engine/src/operations/storage-holders.ts",
      "engine/src/lifecycle/volume-delete-refusal.ts",
      "core/src/cli/commands/storage-prune.ts",
      "core/src/cli/command-specs/app/storage/prune.ts",
    ],
  },
  {
    feature: "storage-reset",
    guide: "docs/guides/cli/storage.mdx",
    sources: [
      "engine/src/operations/storage-reset.ts",
      "engine/src/operations/storage-reset-app.ts",
      "engine/src/operations/storage-reset-approval.ts",
      "engine/src/operations/storage-reset-execution.ts",
      "engine/src/operations/storage-reset-ledger.ts",
      "engine/src/operations/storage-reset-planned.ts",
      "engine/src/operations/storage-reset-refusals.ts",
      "engine/src/operations/storage-reset-selection.ts",
      "core/src/cli/command-specs/app/storage/reset.ts",
    ],
  },
  {
    feature: "unindexed-alias-routing",
    guide: "docs/guides/cli/cache-refresh.mdx",
    sources: [
      "core/src/cli/alias-route.ts",
      "core/src/cli/composed-alias-policy.ts",
      "core/src/cli/routed-alias-policy.ts",
      "core/src/cli/unindexed-alias-route.ts",
    ],
  },
  {
    feature: "user-app-info",
    guide: "docs/guides/tutorial/app-lifecycle.mdx",
    sources: [
      "container-runtime/src/podman/inspect-stop.ts",
      "core/src/cli/commands/info-render.ts",
      "engine/src/operations/info.ts",
    ],
  },
  {
    feature: "wordpress-plugin-sync",
    guide: "docs/guides/recipes/wordpress-plugin-workflow.mdx",
    sources: [
      "core/container-helper/scaffold_wordpress_plugin.go",
      "core/container-helper/scaffold_wordpress_plugin_site.go",
      "core/container-helper/scaffold_wordpress_plugin_sync.go",
      "core/container-helper/scaffold_wordpress_plugin_sync_record.go",
    ],
  },
];
