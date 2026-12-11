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

/**
 * Generated module every generator reaches through `@lando/sdk/schema`. The catalog
 * rewrites it in place, so a generator that imports the SDK while that write is in
 * flight can observe a truncated module. `groupCodegenWaves` therefore runs this
 * entry alone in the first wave, ahead of every other entry.
 */
export const CODEGEN_FOUNDATION_ID = "core-service-env-catalog";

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
    id: "mutagen-versions",
    ownership: "committed-pin",
    script: "build-mutagen-versions.ts",
    workspace: "repo",
  },
  {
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
    id: "sdk-declarations",
    ownership: "derived",
    script: "build-sdk-declarations.ts",
    workspace: "repo",
  },
  {
    // Bake the runtime catalog before command modules import the bootstrap layers.
    dependsOn: ["author-dependency-worker"],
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
      "command-registry-manifest",
    ],
  },
  {
    id: "persisted-schema-snapshot",
    ownership: "derived",
    script: "build-persisted-schema-snapshot.ts",
    workspace: "repo",
    // Imports the container-runtime persisted stores, which reach the generated provider images.
    dependsOn: ["provider-images"],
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
    id: "config-lint-rule-reference",
    ownership: "derived",
    script: "build-config-lint-rule-reference.ts",
    workspace: "repo",
  },
  {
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
  const foundation = catalog.filter((entry) => entry.id === CODEGEN_FOUNDATION_ID);

  // Every other entry implicitly depends on the foundation, so it is placed alone
  // ahead of the dependency-ordered waves below.
  if (foundation.length > 0) {
    waves.push(foundation);
    for (const entry of foundation) remaining.delete(entry.id);
  }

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
