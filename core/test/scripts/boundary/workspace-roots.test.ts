import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

import { BOUNDARY_RULES, BOUNDARY_RULE_IDS } from "../../../../scripts/boundary/registry.ts";
import {
  ALL_PACKAGE_SOURCE_ROOTS,
  ALL_PACKAGE_WALK_ROOTS,
  CORE_AND_PLUGIN_SOURCE_ROOTS,
  NON_PLUGIN_SOURCE_ROOTS,
} from "../../../../scripts/boundary/workspace-roots.ts";
import * as deprecations from "../../../../scripts/check-deprecations.ts";
import * as telemetryInventory from "../../../../scripts/check-telemetry-inventory.ts";

const repoRoot = resolve(import.meta.dir, "../../../..");

/** Rules that are narrow by design and deliberately excluded from the shared source-root tiers. */
const NARROW_BY_DESIGN: ReadonlyMap<string, readonly string[]> = new Map([
  ["env-helper", ["plugins/service-lando/src/services"]],
  [
    "invocation-cwd",
    [
      "core/src/cli/commands",
      "core/src/cli/command-specs",
      "core/src/app",
      "engine/src/operations",
      "engine/src/services",
      "mcp/src",
      "plugins/*/src",
    ],
  ],
  ["cli-spawn-env", ["*/test", "plugins/*/test", "core/src/testing", "scripts"]],
]);

const OWNER_EXCLUDING_RULES: ReadonlyMap<string, string> = new Map([
  ["managed-file", "managed-file/src"],
  ["network", "http-client/src"],
  ["paths", "paths/src"],
  ["redaction", "redaction/src"],
  ["renderer", "renderer/src"],
  ["state-store", "state-store/src"],
]);

const CORE_AND_PLUGIN_RULE_IDS = ["effect-idioms", "machine-output", "probe"] as const;

const ALL_PACKAGE_RULE_IDS = ["import-cycle", "generated-output"] as const;

const rootCoversPath = (root: string, path: string): boolean => {
  const rootSegments = root.split("/");
  const pathSegments = path.split("/");
  if (rootSegments.length !== pathSegments.length) return false;
  return rootSegments.every((segment, index) => segment === "*" || segment === pathSegments[index]);
};

const workspacePackageDirs = async (): Promise<readonly string[]> => {
  const rootManifest: unknown = await Bun.file(resolve(repoRoot, "package.json")).json();
  const workspaces =
    typeof rootManifest === "object" && rootManifest !== null && "workspaces" in rootManifest
      ? (rootManifest as { workspaces: { packages: readonly string[] } }).workspaces.packages
      : [];
  const dirs: string[] = [];
  for (const workspace of workspaces) {
    if (!workspace.endsWith("/*")) {
      dirs.push(workspace);
      continue;
    }
    const globRoot = workspace.slice(0, -2);
    const entries = await readdir(resolve(repoRoot, globRoot), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) dirs.push(`${globRoot}/${entry.name}`);
    }
  }
  return dirs;
};

describe("workspace source-root drift gate", () => {
  test("covers every workspace package's src/ tree in ALL_PACKAGE_SOURCE_ROOTS", async () => {
    // Given: every package.json workspace entry, with `plugins/*` expanded against disk
    const packageDirs = await workspacePackageDirs();

    // When: filtering to packages that actually have a src/ tree
    const packagesWithSource = packageDirs.filter((dir) => existsSync(resolve(repoRoot, dir, "src")));

    // Then: known package families and every discovered source tree are covered
    expect(packagesWithSource).toEqual(
      expect.arrayContaining(["core", "sdk", "container-runtime", "managed-file", "paths", "state-store"]),
    );
    expect(packagesWithSource.some((dir) => dir.startsWith("plugins/"))).toBe(true);
    for (const dir of packagesWithSource) {
      const sourcePath = `${dir}/src`;
      const covered = ALL_PACKAGE_SOURCE_ROOTS.some((root) => rootCoversPath(root, sourcePath));
      expect(covered).toBe(true);
    }
  });

  test("reserves the future landofile and engine source roots", () => {
    // Given / When / Then
    expect(ALL_PACKAGE_SOURCE_ROOTS).toEqual(expect.arrayContaining(["landofile/src", "engine/src"]));
    expect(NON_PLUGIN_SOURCE_ROOTS).toEqual(expect.arrayContaining(["landofile/src", "engine/src"]));
  });

  test("covers Landofile implementation code with shared runtime behavior gates", () => {
    // Given / When / Then
    expect(CORE_AND_PLUGIN_SOURCE_ROOTS).toContain("landofile/src");
    expect(ALL_PACKAGE_WALK_ROOTS).toContain("landofile/src");
  });

  test("covers engine implementation code with shared runtime behavior gates", () => {
    // Given / When / Then
    expect(CORE_AND_PLUGIN_SOURCE_ROOTS).toContain("engine/src");
    expect(ALL_PACKAGE_WALK_ROOTS).toContain("engine/src");
  });

  test("covers managed-file implementation code in every primitive source tier", () => {
    // Given / When / Then
    expect(CORE_AND_PLUGIN_SOURCE_ROOTS).toContain("managed-file/src");
    expect(ALL_PACKAGE_SOURCE_ROOTS).toContain("managed-file/src");
    expect(ALL_PACKAGE_WALK_ROOTS).toContain("managed-file/src");
    expect(NON_PLUGIN_SOURCE_ROOTS).toContain("managed-file/src");
  });

  test("covers source-acquisition implementation code in every primitive source tier", () => {
    // Given / When / Then
    expect(CORE_AND_PLUGIN_SOURCE_ROOTS).toContain("source-acquisition/src");
    expect(ALL_PACKAGE_SOURCE_ROOTS).toContain("source-acquisition/src");
    expect(ALL_PACKAGE_WALK_ROOTS).toContain("source-acquisition/src");
    expect(NON_PLUGIN_SOURCE_ROOTS).toContain("source-acquisition/src");
  });

  test("classifies narrow-by-design rules with their exact current roots", () => {
    // Given: rules that are deliberately scoped narrower than the shared tiers
    for (const [id, expectedRoots] of NARROW_BY_DESIGN) {
      // When: reading the rule's declared scope from the live registry
      const rule = BOUNDARY_RULES.get(id);

      // Then: it exists and its roots match the documented narrow allowlist exactly
      expect(rule).toBeDefined();
      expect(rule?.scope.roots).toEqual(expectedRoots);
    }
  });

  test("routes runtime boundary rules through the shared tier with the provider mapping extension", () => {
    // Given: residual rules whose behavior applies across every shipped runtime source tier
    for (const id of CORE_AND_PLUGIN_RULE_IDS) {
      // When: reading each rule's declared scope from the live registry
      const rule = BOUNDARY_RULES.get(id);

      // Then: every scope consumes the shared core-and-plugin roots exactly
      expect(rule).toBeDefined();
      expect(rule?.scope.roots).toEqual(
        id === "effect-idioms"
          ? [...CORE_AND_PLUGIN_SOURCE_ROOTS, "container-runtime/src", "sdk/src"]
          : CORE_AND_PLUGIN_SOURCE_ROOTS,
      );
    }
  });

  test("routes owner-excluding rules through the shared runtime tier minus only their owner", () => {
    // Given: behavioral rules whose owning implementation must be excluded
    for (const [id, ownerRoot] of OWNER_EXCLUDING_RULES) {
      // When: reading the rule's declared scope from the live registry
      const rule = BOUNDARY_RULES.get(id);

      // Then: every shared runtime consumer remains covered except the owning implementation
      expect(rule).toBeDefined();
      const expectedRoots = CORE_AND_PLUGIN_SOURCE_ROOTS.filter((root) => root !== ownerRoot);
      expect(rule?.scope.roots).toEqual(id === "renderer" ? [...expectedRoots, "core/bin"] : expectedRoots);
      expect(rule?.carveOuts).toEqual({ files: [], prefixes: [] });
    }
  });

  test("routes package-wide boundary rules through the all-package source tier", () => {
    // Given: the rules that inspect every first-party package source tree
    for (const id of ALL_PACKAGE_RULE_IDS) {
      // When: reading each rule's declared scope from the live registry
      const rule = BOUNDARY_RULES.get(id);

      // Then: every scope consumes the shared all-package roots exactly
      expect(rule).toBeDefined();
      expect(rule?.scope.roots).toEqual(ALL_PACKAGE_SOURCE_ROOTS);
    }
  });

  test("routes the package DAG rule through workspace manifests and package sources", () => {
    // Given / When
    const rule = BOUNDARY_RULES.get("package-dag");

    // Then
    expect(rule?.scope.roots).toEqual(["."]);
    expect(rule?.scope.extensions).toEqual([".json", ".ts", ".tsx", ".mts", ".cts"]);
  });

  test("classifies every registered rule into exactly one source-root tier", () => {
    // Given
    const classifiedIds = [
      ...NARROW_BY_DESIGN.keys(),
      ...CORE_AND_PLUGIN_RULE_IDS,
      ...ALL_PACKAGE_RULE_IDS,
      ...OWNER_EXCLUDING_RULES.keys(),
      "package-dag",
      "spec-reference",
    ];

    // When
    const uniqueIds = new Set(classifiedIds);

    // Then
    expect(uniqueIds.size).toBe(classifiedIds.length);
    expect([...uniqueIds].sort()).toEqual([...BOUNDARY_RULE_IDS].sort());
  });

  test("policies the reverse-direction tier as the all-package tier minus plugins", () => {
    // Given
    const expectedRoots: readonly string[] = ALL_PACKAGE_SOURCE_ROOTS.filter(
      (root) => !root.startsWith("plugins/"),
    );
    const actualRoots: readonly string[] = NON_PLUGIN_SOURCE_ROOTS;

    // When / Then
    expect(actualRoots).toEqual(expectedRoots);
  });

  test("routes walk-based gates through the shared plain-directory roots", () => {
    // Given: the two gates that recursively walk plain directories
    const gateModules = [telemetryInventory, deprecations];

    // When: reading their exported scan-root declarations
    // Then: both gates consume the shared walk roots exactly
    for (const gateModule of gateModules) {
      expect(gateModule).toMatchObject({ SCANNED_ROOTS: ALL_PACKAGE_WALK_ROOTS });
    }
  });
});
