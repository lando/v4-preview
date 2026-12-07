import { resolve } from "node:path";

export type CodegenOwnership = "committed-pin" | "committed-workflow" | "derived";
export type CodegenWorkspace = "repo" | "core";

export type CodegenCatalogEntry = {
  readonly id: string;
  readonly ownership: CodegenOwnership;
  readonly script: string;
  readonly workspace: CodegenWorkspace;
  readonly dependsOn?: readonly string[];
};

export type CodegenCommand = {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd: string;
};

/** Ordered source of truth for codegen execution and output ownership. */
export const CODEGEN_CATALOG = [
  {
    id: "author-dependency-worker",
    ownership: "derived",
    script: "build-author-dependency-worker.ts",
    workspace: "repo",
  },
  {
    id: "build-guide-scenarios",
    dependsOn: ["core-service-env-catalog"],
    ownership: "derived",
    script: "build-guide-scenarios.ts",
    workspace: "repo",
  },
  {
    id: "build-recipe-readmes",
    ownership: "derived",
    script: "build-recipe-readmes.ts",
    workspace: "repo",
  },
  {
    // Imports every bundled plugin, including their mutagen and PHP msmtp pins and the
    // provider-image pins that `@lando/container-runtime` re-exports.
    // Without these edges pin generators and importers run in the same
    // wave and the import can observe the file mid-truncation (`Bun.write` is
    // not atomic), which surfaces as `JSON Parse error: Unexpected EOF`.
    dependsOn: [
      "author-dependency-worker",
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "tomcat-catalog",
      "node-releases",
      "provider-images",
    ],
    id: "bundled-plugins",
    ownership: "derived",
    script: "build-bundled-plugins.ts",
    workspace: "repo",
  },
  {
    // Imports `@lando/sdk/schema`, which re-exports generated/core-service-env.ts.
    // Sharing a wave with that catalog writer lets the import observe a truncated
    // file (`Bun.write` is not atomic).
    dependsOn: ["core-service-env-catalog"],
    id: "mutagen-versions",
    ownership: "committed-pin",
    script: "build-mutagen-versions.ts",
    workspace: "repo",
  },
  {
    dependsOn: ["core-service-env-catalog"],
    id: "docker-cli-versions",
    ownership: "committed-pin",
    script: "build-docker-cli-versions.ts",
    workspace: "repo",
  },
  {
    id: "php-msmtp-pins",
    ownership: "committed-pin",
    script: "build-php-msmtp-pins.ts",
    workspace: "repo",
  },
  {
    id: "github-actions-pins",
    ownership: "committed-pin",
    script: "build-github-actions-pins.ts",
    workspace: "repo",
  },
  {
    id: "tomcat-catalog",
    ownership: "derived",
    script: "build-tomcat-catalog.ts",
    workspace: "repo",
  },
  {
    id: "node-releases",
    ownership: "derived",
    script: "build-node-releases.ts",
    workspace: "repo",
  },
  {
    id: "provider-images",
    ownership: "derived",
    script: "build-provider-images.ts",
    workspace: "repo",
  },
  {
    id: "compose-fixture-manifest",
    ownership: "derived",
    script: "build-compose-fixture-manifest.ts",
    workspace: "repo",
  },
  {
    id: "bundled-recipes",
    dependsOn: ["core-service-env-catalog"],
    ownership: "derived",
    script: "build-bundled-recipes.ts",
    workspace: "repo",
  },
  {
    // Also imports every bundled plugin; see `bundled-plugins`.
    dependsOn: [
      "author-dependency-worker",
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "tomcat-catalog",
      "node-releases",
      "provider-images",
    ],
    id: "setup-plugin-flags",
    ownership: "derived",
    script: "build-setup-plugin-flags.ts",
    workspace: "repo",
  },
  {
    id: "bundled-command-descriptors",
    ownership: "derived",
    script: "build-bundled-command-descriptors.ts",
    workspace: "repo",
    dependsOn: ["bundled-plugins", "setup-plugin-flags"],
  },
  {
    id: "mcp-allowlist",
    ownership: "derived",
    script: "build-mcp-allowlist.ts",
    workspace: "repo",
    dependsOn: ["setup-plugin-flags", "bundled-command-descriptors"],
  },
  {
    id: "host-proxy-allowlist",
    ownership: "derived",
    script: "build-host-proxy-allowlist.ts",
    workspace: "repo",
    dependsOn: ["setup-plugin-flags", "mcp-allowlist"],
  },
  {
    id: "core-service-env-catalog",
    ownership: "derived",
    script: "build-core-service-env-catalog.ts",
    workspace: "repo",
  },
  {
    // Bake the runtime catalog before command modules import the bootstrap layers.
    dependsOn: ["core-service-env-catalog", "author-dependency-worker"],
    id: "schema-deprecations",
    ownership: "derived",
    script: "build-schema-deprecations.ts",
    workspace: "repo",
  },
  {
    id: "command-registry-manifest",
    ownership: "derived",
    script: "build-command-registry-manifest.ts",
    workspace: "core",
    // Imports the command graph, including doctor's host-proxy allowlist check, which reads the generated allowlist.
    dependsOn: [
      "setup-plugin-flags",
      "mcp-allowlist",
      "schema-deprecations",
      "bundled-command-descriptors",
      "host-proxy-allowlist",
    ],
  },
  {
    // Imports `@lando/sdk/schema`, which re-exports generated/core-service-env.ts.
    // Sharing a wave with that catalog writer lets the import observe a truncated
    // file (`Bun.write` is not atomic).
    dependsOn: ["core-service-env-catalog"],
    id: "compiled-decoders",
    ownership: "derived",
    script: "build-compiled-decoders.ts",
    workspace: "repo",
  },
  {
    id: "schema-snapshot",
    ownership: "derived",
    script: "build-schema-snapshot.ts",
    workspace: "repo",
    dependsOn: [
      "bundled-command-descriptors",
      "bundled-plugins",
      "bundled-recipes",
      "setup-plugin-flags",
      "mcp-allowlist",
      "host-proxy-allowlist",
      "core-service-env-catalog",
      "command-registry-manifest",
    ],
  },
  {
    id: "persisted-schema-snapshot",
    ownership: "derived",
    script: "build-persisted-schema-snapshot.ts",
    workspace: "repo",
    dependsOn: ["core-service-env-catalog"],
  },
  {
    id: "command-reference",
    ownership: "derived",
    script: "build-command-reference.ts",
    workspace: "repo",
    dependsOn: ["command-registry-manifest", "bundled-plugins", "bundled-command-descriptors"],
  },
  {
    id: "compose-key-matrix",
    ownership: "derived",
    script: "build-compose-key-matrix.ts",
    workspace: "repo",
  },
  {
    // Imports @lando/service-lando and its PHP msmtp pins; see `bundled-plugins`.
    dependsOn: ["php-msmtp-pins", "tomcat-catalog", "node-releases"],
    id: "service-type-reference",
    ownership: "derived",
    script: "build-service-type-reference.ts",
    workspace: "repo",
  },
  {
    dependsOn: ["php-msmtp-pins", "tomcat-catalog", "node-releases"],
    id: "service-listener-reference",
    ownership: "derived",
    script: "build-service-listener-reference.ts",
    workspace: "repo",
  },
  {
    // Imports CONFIG_LINT_RULES from @lando/sdk/schema; see core-service-env-catalog consumers.
    dependsOn: ["core-service-env-catalog"],
    id: "config-lint-rule-reference",
    ownership: "derived",
    script: "build-config-lint-rule-reference.ts",
    workspace: "repo",
  },
  {
    dependsOn: ["core-service-env-catalog"],
    id: "warning-code-reference",
    ownership: "derived",
    script: "build-warning-code-reference.ts",
    workspace: "repo",
  },
  {
    id: "opentui-native-stubs",
    ownership: "derived",
    script: "build-opentui-native-stubs.ts",
    workspace: "repo",
  },
  {
    dependsOn: ["core-service-env-catalog"],
    id: "php-base-images",
    ownership: "derived",
    script: "build-php-base-images.ts",
    workspace: "repo",
  },
  {
    id: "ci-workflow",
    ownership: "committed-workflow",
    script: "build-ci-workflow.ts",
    workspace: "repo",
  },
  {
    id: "ci-rerun-workflow",
    ownership: "committed-workflow",
    script: "build-ci-rerun-workflow.ts",
    workspace: "repo",
    dependsOn: ["ci-workflow"],
  },
  {
    id: "nightly-workflow",
    ownership: "committed-workflow",
    script: "build-nightly-workflow.ts",
    workspace: "repo",
  },
  {
    id: "dependency-audit-workflow",
    ownership: "committed-workflow",
    script: "build-dependency-audit-workflow.ts",
    workspace: "repo",
  },
  {
    id: "ci-timing-report-workflow",
    ownership: "committed-workflow",
    script: "build-ci-timing-report-workflow.ts",
    workspace: "repo",
  },
  {
    id: "install-lifecycle-workflow",
    ownership: "committed-workflow",
    script: "build-install-lifecycle-journey-workflow.ts",
    workspace: "repo",
  },
  {
    id: "release-workflow",
    ownership: "committed-workflow",
    script: "build-release-workflow.ts",
    workspace: "repo",
  },
  {
    id: "provider-matrix-workflow",
    ownership: "committed-workflow",
    script: "build-provider-matrix-workflow.ts",
    workspace: "repo",
  },
  {
    id: "runtime-bundle-workflow",
    ownership: "committed-workflow",
    script: "build-runtime-bundle-workflow.ts",
    workspace: "repo",
  },
  {
    id: "compose-vendor-bump-workflow",
    ownership: "committed-workflow",
    script: "build-compose-vendor-bump-workflow.ts",
    workspace: "repo",
  },
  {
    id: "tomcat-bump-workflow",
    ownership: "committed-workflow",
    script: "build-tomcat-bump-workflow.ts",
    workspace: "repo",
  },
  {
    id: "node-releases-bump-workflow",
    ownership: "committed-workflow",
    script: "build-node-releases-bump-workflow.ts",
    workspace: "repo",
  },
  {
    id: "test-timings-refresh-workflow",
    ownership: "committed-workflow",
    script: "build-test-timings-refresh-workflow.ts",
    workspace: "repo",
  },
  {
    id: "xdebug-bump-workflow",
    ownership: "committed-workflow",
    script: "build-xdebug-bump-workflow.ts",
    workspace: "repo",
  },
  {
    id: "platform-readiness-workflow",
    ownership: "committed-workflow",
    script: "build-platform-readiness-workflow.ts",
    workspace: "repo",
  },
  {
    id: "drupal-journey-workflow",
    ownership: "committed-workflow",
    script: "build-drupal-journey-workflow.ts",
    workspace: "repo",
  },
  {
    id: "rails-journey-workflow",
    ownership: "committed-workflow",
    script: "build-rails-journey-workflow.ts",
    workspace: "repo",
  },
  {
    id: "workflow-performance-workflow",
    ownership: "committed-workflow",
    script: "build-workflow-performance-workflow.ts",
    workspace: "repo",
  },
  {
    id: "stock-artifact-age-canary-workflow",
    ownership: "committed-workflow",
    script: "build-stock-artifact-age-canary-workflow.ts",
    workspace: "repo",
  },
] as const satisfies readonly CodegenCatalogEntry[];

const SCRIPT_DIRECTORY = import.meta.dirname;
const REPOSITORY_ROOT = resolve(SCRIPT_DIRECTORY, "..");
const WORKSPACE_ROOTS = {
  repo: REPOSITORY_ROOT,
  core: resolve(REPOSITORY_ROOT, "core"),
} as const satisfies Record<CodegenWorkspace, string>;

export const resolveCodegenCommand = (entry: CodegenCatalogEntry): CodegenCommand => ({
  cmd: [process.execPath, "run", resolve(SCRIPT_DIRECTORY, entry.script)],
  cwd: WORKSPACE_ROOTS[entry.workspace],
});

export const groupCodegenWaves = (
  catalog: readonly CodegenCatalogEntry[] = CODEGEN_CATALOG,
): readonly (readonly CodegenCatalogEntry[])[] => {
  const knownIds = new Set(catalog.map((entry) => entry.id));
  const remaining = new Set(knownIds);
  const waves: CodegenCatalogEntry[][] = [];

  while (remaining.size > 0) {
    const ready = catalog.filter((entry) => {
      if (!remaining.has(entry.id)) return false;
      return (entry.dependsOn ?? []).every((dependency) => {
        if (!knownIds.has(dependency)) {
          throw new Error(`Unknown codegen dependency ${dependency} for ${entry.id}.`);
        }
        return !remaining.has(dependency);
      });
    });
    if (ready.length === 0) {
      throw new Error(`Unresolvable codegen dependencies: ${[...remaining].join(", ")}`);
    }
    waves.push(ready);
    for (const entry of ready) remaining.delete(entry.id);
  }

  return waves;
};
