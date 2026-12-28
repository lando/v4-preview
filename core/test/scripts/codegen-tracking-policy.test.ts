import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type CatalogEntry = {
  readonly id: string;
  readonly ownership: "committed-pin" | "derived";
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
    ids: ["setup-plugin-flags", "bundled-command-descriptors"],
    ignoreProbe: "core/src/cli/generated/setup-plugin-flags.ts",
    trackingPath: "core/src/cli/generated",
  },
  {
    ids: ["config-key-candidates"],
    ignoreProbe: "core/src/cli/generated/config-key-candidates.ts",
    trackingPath: "core/src/cli/generated",
  },
  {
    ids: ["mcp-allowlist"],
    ignoreProbe: "mcp/src/generated/mcp-allowlist.ts",
    trackingPath: "mcp/src/generated",
  },
  {
    ids: ["provider-images"],
    ignoreProbe: "container-runtime/src/generated/provider-images.ts",
    trackingPath: "container-runtime/src/generated/provider-images.ts",
  },
  {
    ids: ["sigstore-trusted-root"],
    ignoreProbe: "engine/src/update/generated/sigstore-trusted-root.ts",
    trackingPath: "engine/src/update/generated/sigstore-trusted-root.ts",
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
      (entry.ownership === "committed-pin" || entry.ownership === "derived"),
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
});
