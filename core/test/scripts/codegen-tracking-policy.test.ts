import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type CatalogEntry = {
  readonly id: string;
  readonly ownership: "committed-pin" | "committed-workflow" | "derived";
};

type CodegenCatalogModule = {
  readonly CODEGEN_CATALOG: readonly CatalogEntry[];
};

const derivedTypeScriptPolicies = [
  {
    ids: ["tomcat-catalog"],
    ignoreProbe: "plugins/service-lando/src/services/generated/tomcat-catalog.ts",
    trackingPath: "plugins/service-lando/src/services/generated/tomcat-catalog.ts",
  },
  {
    ids: ["node-releases"],
    ignoreProbe: "plugins/service-lando/src/services/generated/node-releases.ts",
    trackingPath: "plugins/service-lando/src/services/generated/node-releases.ts",
  },
  {
    ids: ["command-registry-manifest"],
    ignoreProbe: "core/src/cli/allowlists/recipe-post-init.ts",
    trackingPath: "core/src/cli/allowlists/recipe-post-init.ts",
  },
  {
    ids: ["command-registry-manifest"],
    ignoreProbe: "docs/reference/recipe-post-init.mdx",
    trackingPath: "docs/reference/recipe-post-init.mdx",
  },
  {
    ids: ["service-type-reference"],
    ignoreProbe: "docs/reference/service-types.mdx",
    trackingPath: "docs/reference/service-types.mdx",
  },
  {
    ids: ["service-listener-reference"],
    ignoreProbe: "docs/reference/service-listeners.mdx",
    trackingPath: "docs/reference/service-listeners.mdx",
  },
  {
    ids: ["config-lint-rule-reference"],
    ignoreProbe: "docs/reference/config-lint-rules.mdx",
    trackingPath: "docs/reference/config-lint-rules.mdx",
  },
  {
    ids: ["warning-code-reference"],
    ignoreProbe: "docs/reference/warning-codes.mdx",
    trackingPath: "docs/reference/warning-codes.mdx",
  },
  {
    ids: ["command-registry-manifest", "setup-plugin-flags"],
    ignoreProbe: "core/src/cli/generated/command-ids.ts",
    trackingPath: "core/src/cli/generated",
  },
  {
    ids: ["mcp-allowlist", "host-proxy-allowlist"],
    ignoreProbe: "mcp/src/generated/mcp-allowlist.ts",
    trackingPath: "core/src/cli/generated",
  },
  {
    ids: ["provider-images"],
    ignoreProbe: "container-runtime/src/generated/provider-images.ts",
    trackingPath: "container-runtime/src/generated/provider-images.ts",
  },
  {
    ids: ["bundled-plugins"],
    ignoreProbe: "core/src/plugins/generated/bundled.ts",
    trackingPath: "core/src/plugins/generated",
  },
  {
    ids: ["bundled-recipes"],
    ignoreProbe: "scaffold/src/generated/bundled-recipes.ts",
    trackingPath: "scaffold/src/generated",
  },
  {
    ids: ["opentui-native-stubs"],
    ignoreProbe: "scripts/generated/opentui-native/catalog.generated.ts",
    trackingPath: "scripts/generated/opentui-native",
  },
] as const;

const committedWorkflowPolicies = [
  { id: "ci-workflow", path: ".github/workflows/ci.yml" },
  { id: "nightly-workflow", path: ".github/workflows/nightly.yml" },
  { id: "release-workflow", path: ".github/workflows/release.yml" },
  { id: "provider-matrix-workflow", path: ".github/workflows/provider-matrix.yml" },
  { id: "runtime-bundle-workflow", path: ".github/workflows/runtime-bundle.yml" },
  { id: "compose-vendor-bump-workflow", path: ".github/workflows/compose-vendor-bump.yml" },
  { id: "tomcat-bump-workflow", path: ".github/workflows/tomcat-bump.yml" },
  { id: "node-releases-bump-workflow", path: ".github/workflows/node-releases-bump.yml" },
  { id: "xdebug-bump-workflow", path: ".github/workflows/xdebug-bump.yml" },
  { id: "platform-readiness-workflow", path: ".github/workflows/platform-readiness.yml" },
  { id: "drupal-journey-workflow", path: ".github/workflows/drupal-journey.yml" },
  { id: "rails-journey-workflow", path: ".github/workflows/rails-journey.yml" },
  { id: "stock-artifact-age-canary-workflow", path: ".github/workflows/stock-artifact-age-canary.yml" },
] as const;

const isCodegenCatalogModule = (value: unknown): value is CodegenCatalogModule =>
  typeof value === "object" &&
  value !== null &&
  "CODEGEN_CATALOG" in value &&
  Array.isArray(value.CODEGEN_CATALOG) &&
  value.CODEGEN_CATALOG.every(
    (entry: unknown) =>
      typeof entry === "object" &&
      entry !== null &&
      "id" in entry &&
      typeof entry.id === "string" &&
      "ownership" in entry &&
      (entry.ownership === "committed-pin" ||
        entry.ownership === "committed-workflow" ||
        entry.ownership === "derived"),
  );

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const catalogModuleUrl = pathToFileURL(resolve(repositoryRoot, "scripts/codegen-catalog.ts")).href;
const importedCatalogModule: unknown = await import(catalogModuleUrl);
if (!isCodegenCatalogModule(importedCatalogModule)) {
  throw new TypeError("codegen catalog module does not satisfy its tracking-policy contract");
}
const catalogById = new Map(importedCatalogModule.CODEGEN_CATALOG.map((entry) => [entry.id, entry]));

const runGit = async (
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string }> => {
  const child = Bun.spawn({
    cmd: ["git", ...args],
    cwd: repositoryRoot,
    stderr: "ignore",
    stdout: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { exitCode, stdout };
};

describe("codegen tracking policy", () => {
  test("keeps derived TypeScript families ignored and untracked under their catalog generators", async () => {
    // When
    const policies = await Promise.all(
      derivedTypeScriptPolicies.map(async ({ ids, ignoreProbe, trackingPath }) => ({
        ids,
        ignored: await runGit(["check-ignore", "--no-index", "--quiet", "--", ignoreProbe]),
        tracked: await runGit(["ls-files", "--", trackingPath]),
      })),
    );

    // Then
    for (const policy of policies) {
      expect(policy.ids.map((id) => catalogById.get(id)?.ownership)).toEqual(policy.ids.map(() => "derived"));
      expect(policy.ignored.exitCode).toBe(0);
      expect(policy.tracked.stdout).toBe("");
    }
  });

  test("keeps committed workflow outputs tracked and outside ignore policy", async () => {
    // When
    const policies = await Promise.all(
      committedWorkflowPolicies.map(async ({ id, path }) => ({
        id,
        ignored: await runGit(["check-ignore", "--no-index", "--quiet", "--", path]),
        path,
        tracked: await runGit(["ls-files", "--", path]),
      })),
    );

    // Then
    for (const policy of policies) {
      expect(catalogById.get(policy.id)?.ownership).toBe("committed-workflow");
      expect(policy.ignored.exitCode).toBe(1);
      expect(policy.tracked.stdout.trim()).toBe(policy.path);
    }
  });
});
