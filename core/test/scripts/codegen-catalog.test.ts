import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type CatalogEntry = {
  readonly id: string;
  readonly ownership: "committed-pin" | "committed-workflow" | "derived";
  readonly script: string;
  readonly workspace: "core" | "repo";
  readonly dependsOn?: readonly string[];
};

type CodegenCommand = {
  readonly cmd: readonly string[];
  readonly cwd: string;
};

type CodegenCatalogModule = {
  readonly CODEGEN_CATALOG: readonly CatalogEntry[];
  readonly resolveCodegenCommand: (entry: CatalogEntry) => CodegenCommand;
  readonly groupCodegenWaves: (catalog?: readonly CatalogEntry[]) => readonly (readonly CatalogEntry[])[];
};

const isCodegenCatalogModule = (value: unknown): value is CodegenCatalogModule => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("CODEGEN_CATALOG" in value) ||
    !("resolveCodegenCommand" in value) ||
    !("groupCodegenWaves" in value) ||
    !Array.isArray(value.CODEGEN_CATALOG) ||
    typeof value.resolveCodegenCommand !== "function" ||
    typeof value.groupCodegenWaves !== "function"
  ) {
    return false;
  }

  return value.CODEGEN_CATALOG.every((entry: unknown) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("id" in entry) ||
      !("ownership" in entry) ||
      !("script" in entry) ||
      !("workspace" in entry)
    ) {
      return false;
    }

    return (
      ["dependsOn,id,ownership,script,workspace", "id,ownership,script,workspace"].includes(
        Object.keys(entry).sort().join(","),
      ) &&
      typeof entry.id === "string" &&
      (!("dependsOn" in entry) ||
        (Array.isArray(entry.dependsOn) && entry.dependsOn.every((id: unknown) => typeof id === "string"))) &&
      (entry.ownership === "committed-pin" ||
        entry.ownership === "committed-workflow" ||
        entry.ownership === "derived") &&
      typeof entry.script === "string" &&
      (entry.workspace === "core" || entry.workspace === "repo")
    );
  });
};

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const packageJson: unknown = await Bun.file(resolve(repositoryRoot, "package.json")).json();
const catalogModuleUrl = pathToFileURL(resolve(repositoryRoot, "scripts/codegen-catalog.ts")).href;
const importedCatalogModule: unknown = await import(catalogModuleUrl);
if (!isCodegenCatalogModule(importedCatalogModule)) {
  throw new TypeError("codegen catalog module does not satisfy its runtime contract");
}
const { CODEGEN_CATALOG, groupCodegenWaves, resolveCodegenCommand } = importedCatalogModule;
const catalog = CODEGEN_CATALOG;
const expectedCatalogRows = [
  ["author-dependency-worker", "derived", "build-author-dependency-worker.ts", "repo"],
  ["build-guide-scenarios", "derived", "build-guide-scenarios.ts", "repo", ["core-service-env-catalog"]],
  ["build-recipe-readmes", "derived", "build-recipe-readmes.ts", "repo"],
  [
    "bundled-plugins",
    "derived",
    "build-bundled-plugins.ts",
    "repo",
    [
      "author-dependency-worker",
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "tomcat-catalog",
      "node-releases",
      "provider-images",
    ],
  ],
  ["mutagen-versions", "committed-pin", "build-mutagen-versions.ts", "repo", ["core-service-env-catalog"]],
  [
    "docker-cli-versions",
    "committed-pin",
    "build-docker-cli-versions.ts",
    "repo",
    ["core-service-env-catalog"],
  ],
  ["php-msmtp-pins", "committed-pin", "build-php-msmtp-pins.ts", "repo"],
  ["github-actions-pins", "committed-pin", "build-github-actions-pins.ts", "repo"],
  ["tomcat-catalog", "derived", "build-tomcat-catalog.ts", "repo"],
  ["node-releases", "derived", "build-node-releases.ts", "repo"],
  ["provider-images", "derived", "build-provider-images.ts", "repo"],
  ["compose-fixture-manifest", "derived", "build-compose-fixture-manifest.ts", "repo"],
  ["bundled-recipes", "derived", "build-bundled-recipes.ts", "repo", ["core-service-env-catalog"]],
  [
    "setup-plugin-flags",
    "derived",
    "build-setup-plugin-flags.ts",
    "repo",
    [
      "author-dependency-worker",
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "tomcat-catalog",
      "node-releases",
      "provider-images",
    ],
  ],
  [
    "bundled-command-descriptors",
    "derived",
    "build-bundled-command-descriptors.ts",
    "repo",
    ["bundled-plugins", "setup-plugin-flags"],
  ],
  [
    "mcp-allowlist",
    "derived",
    "build-mcp-allowlist.ts",
    "repo",
    ["setup-plugin-flags", "bundled-command-descriptors"],
  ],
  [
    "host-proxy-allowlist",
    "derived",
    "build-host-proxy-allowlist.ts",
    "repo",
    ["setup-plugin-flags", "mcp-allowlist"],
  ],
  ["core-service-env-catalog", "derived", "build-core-service-env-catalog.ts", "repo"],
  [
    "schema-deprecations",
    "derived",
    "build-schema-deprecations.ts",
    "repo",
    ["core-service-env-catalog", "author-dependency-worker"],
  ],
  [
    "command-registry-manifest",
    "derived",
    "build-command-registry-manifest.ts",
    "core",
    [
      "setup-plugin-flags",
      "mcp-allowlist",
      "schema-deprecations",
      "bundled-command-descriptors",
      "host-proxy-allowlist",
    ],
  ],
  ["compiled-decoders", "derived", "build-compiled-decoders.ts", "repo", ["core-service-env-catalog"]],
  [
    "schema-snapshot",
    "derived",
    "build-schema-snapshot.ts",
    "repo",
    [
      "bundled-command-descriptors",
      "bundled-plugins",
      "bundled-recipes",
      "setup-plugin-flags",
      "mcp-allowlist",
      "host-proxy-allowlist",
      "core-service-env-catalog",
      "command-registry-manifest",
    ],
  ],
  [
    "persisted-schema-snapshot",
    "derived",
    "build-persisted-schema-snapshot.ts",
    "repo",
    ["core-service-env-catalog"],
  ],
  [
    "command-reference",
    "derived",
    "build-command-reference.ts",
    "repo",
    ["command-registry-manifest", "bundled-plugins", "bundled-command-descriptors"],
  ],
  ["compose-key-matrix", "derived", "build-compose-key-matrix.ts", "repo"],
  [
    "service-type-reference",
    "derived",
    "build-service-type-reference.ts",
    "repo",
    ["php-msmtp-pins", "tomcat-catalog", "node-releases"],
  ],
  [
    "service-listener-reference",
    "derived",
    "build-service-listener-reference.ts",
    "repo",
    ["php-msmtp-pins", "tomcat-catalog", "node-releases"],
  ],
  [
    "config-lint-rule-reference",
    "derived",
    "build-config-lint-rule-reference.ts",
    "repo",
    ["core-service-env-catalog"],
  ],
  [
    "warning-code-reference",
    "derived",
    "build-warning-code-reference.ts",
    "repo",
    ["core-service-env-catalog"],
  ],
  ["opentui-native-stubs", "derived", "build-opentui-native-stubs.ts", "repo"],
  ["php-base-images", "derived", "build-php-base-images.ts", "repo", ["core-service-env-catalog"]],
  ["ci-workflow", "committed-workflow", "build-ci-workflow.ts", "repo"],
  ["ci-rerun-workflow", "committed-workflow", "build-ci-rerun-workflow.ts", "repo", ["ci-workflow"]],
  ["nightly-workflow", "committed-workflow", "build-nightly-workflow.ts", "repo"],
  ["dependency-audit-workflow", "committed-workflow", "build-dependency-audit-workflow.ts", "repo"],
  ["ci-timing-report-workflow", "committed-workflow", "build-ci-timing-report-workflow.ts", "repo"],
  ["install-lifecycle-workflow", "committed-workflow", "build-install-lifecycle-journey-workflow.ts", "repo"],
  ["release-workflow", "committed-workflow", "build-release-workflow.ts", "repo"],
  ["provider-matrix-workflow", "committed-workflow", "build-provider-matrix-workflow.ts", "repo"],
  ["runtime-bundle-workflow", "committed-workflow", "build-runtime-bundle-workflow.ts", "repo"],
  ["compose-vendor-bump-workflow", "committed-workflow", "build-compose-vendor-bump-workflow.ts", "repo"],
  ["tomcat-bump-workflow", "committed-workflow", "build-tomcat-bump-workflow.ts", "repo"],
  ["node-releases-bump-workflow", "committed-workflow", "build-node-releases-bump-workflow.ts", "repo"],
  ["test-timings-refresh-workflow", "committed-workflow", "build-test-timings-refresh-workflow.ts", "repo"],
  ["xdebug-bump-workflow", "committed-workflow", "build-xdebug-bump-workflow.ts", "repo"],
  ["platform-readiness-workflow", "committed-workflow", "build-platform-readiness-workflow.ts", "repo"],
  ["drupal-journey-workflow", "committed-workflow", "build-drupal-journey-workflow.ts", "repo"],
  ["rails-journey-workflow", "committed-workflow", "build-rails-journey-workflow.ts", "repo"],
  ["workflow-performance-workflow", "committed-workflow", "build-workflow-performance-workflow.ts", "repo"],
  [
    "stock-artifact-age-canary-workflow",
    "committed-workflow",
    "build-stock-artifact-age-canary-workflow.ts",
    "repo",
  ],
] as const;

describe("codegen catalog", () => {
  test("exposes focused guide scenario generation as a package command", () => {
    // Given
    const scripts =
      typeof packageJson === "object" && packageJson !== null && "scripts" in packageJson
        ? packageJson.scripts
        : undefined;

    // When
    const command =
      typeof scripts === "object" && scripts !== null && "codegen:guide-scenarios" in scripts
        ? scripts["codegen:guide-scenarios"]
        : undefined;

    // Then
    expect(command).toBe("bun run scripts/build-guide-scenarios.ts");
  });

  test("preserves the exact generator order, commands, and workspaces", () => {
    // Given
    const expectedWorkspaceRoots = {
      core: resolve(repositoryRoot, "core"),
      repo: repositoryRoot,
    } as const;
    const expectedCatalog = expectedCatalogRows.map((row) => {
      const [id, ownership, script, workspace, dependsOn] = row;
      return dependsOn === undefined
        ? { id, ownership, script, workspace }
        : { id, ownership, script, workspace, dependsOn };
    });
    const expectedCommands = expectedCatalogRows.map((row) => {
      const [, , script, workspace] = row;
      return {
        cmd: [process.execPath, "run", resolve(repositoryRoot, "scripts", script)],
        cwd: expectedWorkspaceRoots[workspace],
      };
    });

    // When
    const commands = catalog.map((entry) => resolveCodegenCommand(entry));

    // Then
    expect(catalog).toEqual(expectedCatalog);
    expect(catalog.map((entry) => Object.keys(entry).sort())).toEqual(
      expectedCatalog.map((entry) => Object.keys(entry).sort()),
    );
    expect(commands).toEqual(expectedCommands);
  });

  test("generates pins before every generator that imports bundled plugins", async () => {
    // Given: bundled plugins statically import the mutagen and PHP msmtp pins
    // (and the provider-image pins through `@lando/container-runtime`),
    // so any generator that imports the bundled plugin list transitively reads
    // those pins. Derive those generators from source instead of hard-coding ids,
    // so a newly added one is covered automatically.
    const pluginImporters = (
      await Promise.all(
        catalog.map(async (entry) => {
          const source = await Bun.file(resolve(repositoryRoot, "scripts", entry.script)).text();
          return source.includes("bundledPlugins") ? entry : undefined;
        }),
      )
    ).filter((entry) => entry !== undefined);
    const waves = groupCodegenWaves(catalog);
    const waveIndexOf = (id: string): number =>
      waves.findIndex((wave) => wave.some((entry) => entry.id === id));

    // When: each pin generator is placed in a wave.
    const pinWaves = [
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "tomcat-catalog",
      "node-releases",
      "provider-images",
    ].map((id) => ({
      id,
      wave: waveIndexOf(id),
    }));

    // Then: the pin is fully written before any importer reads it. Sharing a wave
    // lets the import observe the file mid-truncation, because `Bun.write`
    // truncates in place (`JSON Parse error: Unexpected EOF` on Windows CI).
    expect(pluginImporters.length).toBeGreaterThan(0);
    for (const pin of pinWaves) {
      expect(pin.wave).toBeGreaterThanOrEqual(0);
      for (const entry of pluginImporters) {
        expect(entry.dependsOn ?? []).toContain(pin.id);
        expect(waveIndexOf(entry.id)).toBeGreaterThan(pin.wave);
      }
    }
  });

  test("generates the core-service-env catalog before every generator that imports it", async () => {
    // Given: `@lando/sdk/schema` re-exports generated/core-service-env.ts, so any
    // generator that imports that barrel can observe a truncated write if it
    // shares a wave with the catalog writer.
    const phpMetadataImporters = ["php-base-images"];
    const schemaImporters = (
      await Promise.all(
        catalog.map(async (entry) => {
          if (entry.id === "core-service-env-catalog") return undefined;
          const source = await Bun.file(resolve(repositoryRoot, "scripts", entry.script)).text();
          return source.includes("@lando/sdk/schema") || phpMetadataImporters.includes(entry.id)
            ? entry
            : undefined;
        }),
      )
    ).filter((entry) => entry !== undefined);
    const waves = groupCodegenWaves(catalog);
    const catalogWave = waves.findIndex((wave) =>
      wave.some((entry) => entry.id === "core-service-env-catalog"),
    );

    // Then: every importer runs in a later wave than the catalog writer.
    expect(schemaImporters.length).toBeGreaterThan(0);
    expect(catalogWave).toBeGreaterThanOrEqual(0);
    for (const entry of schemaImporters) {
      expect(waves.findIndex((wave) => wave.some((candidate) => candidate.id === entry.id))).toBeGreaterThan(
        catalogWave,
      );
    }
  });

  test("workflow generators can run before the core-service-env catalog has been written", async () => {
    const waves = groupCodegenWaves(catalog);
    const writerWave = waves.findIndex((wave) => wave.some(({ id }) => id === "core-service-env-catalog"));
    expect(writerWave).toBeGreaterThanOrEqual(0);
    const entrypoints = waves
      .slice(0, writerWave + 1)
      .flat()
      .filter(({ ownership }) => ownership === "committed-workflow")
      .map(({ script }) => resolve(repositoryRoot, "scripts", script));

    const result = await Bun.build({ entrypoints, target: "bun", metafile: true });

    expect(result.success).toBe(true);
    expect(result.metafile).toBeDefined();
    const generatedModule = resolve(repositoryRoot, "sdk/src/schema/generated/core-service-env.ts");
    const generatedInputs = Object.keys(result.metafile?.inputs ?? {}).filter(
      (input) => resolve(input) === generatedModule,
    );
    expect(generatedInputs).toEqual([]);
  });

  test("generates command graph prerequisites before schema artifacts", () => {
    // Given: schema generation imports the complete command and plugin graph.
    const prerequisiteIds = [
      "bundled-plugins",
      "bundled-recipes",
      "setup-plugin-flags",
      "mcp-allowlist",
      "host-proxy-allowlist",
      "core-service-env-catalog",
      "command-registry-manifest",
    ] as const;

    // When: generator positions are compared with the schema generator.
    const schemaIndex = catalog.findIndex((entry) => entry.id === "schema-snapshot");

    // Then: every imported generated prerequisite already exists.
    for (const id of prerequisiteIds) {
      expect(catalog.findIndex((entry) => entry.id === id)).toBeLessThan(schemaIndex);
    }
  });

  test("classifies ownership and references unique existing scripts", async () => {
    // Given
    const expectedCommittedPins = [
      "mutagen-versions",
      "docker-cli-versions",
      "php-msmtp-pins",
      "github-actions-pins",
    ];
    const expectedCommittedWorkflows = [
      "ci-workflow",
      "ci-rerun-workflow",
      "nightly-workflow",
      "dependency-audit-workflow",
      "ci-timing-report-workflow",
      "install-lifecycle-workflow",
      "release-workflow",
      "provider-matrix-workflow",
      "runtime-bundle-workflow",
      "compose-vendor-bump-workflow",
      "tomcat-bump-workflow",
      "node-releases-bump-workflow",
      "test-timings-refresh-workflow",
      "xdebug-bump-workflow",
      "platform-readiness-workflow",
      "drupal-journey-workflow",
      "rails-journey-workflow",
      "workflow-performance-workflow",
      "stock-artifact-age-canary-workflow",
    ];

    // When
    const ids = catalog.map((entry) => entry.id);
    const scripts = catalog.map((entry) => entry.script);
    const existingScripts = await Promise.all(
      catalog.map((entry) => Bun.file(resolve(repositoryRoot, "scripts", entry.script)).exists()),
    );

    // Then
    expect(new Set(ids).size).toBe(catalog.length);
    expect(new Set(scripts).size).toBe(catalog.length);
    expect(existingScripts).toEqual(catalog.map(() => true));
    expect(
      catalog.every((entry) => (entry.ownership === "committed-workflow") === entry.id.endsWith("-workflow")),
    ).toBe(true);
    expect(catalog.filter((entry) => entry.ownership === "committed-pin").map((entry) => entry.id)).toEqual(
      expectedCommittedPins,
    );
    expect(
      catalog.filter((entry) => entry.ownership === "committed-workflow").map((entry) => entry.id),
    ).toEqual(expectedCommittedWorkflows);
    expect(catalog.filter((entry) => entry.workspace === "core").map((entry) => entry.id)).toEqual([
      "command-registry-manifest",
    ]);
  });

  test("runs independent generators together and waits for explicit dependencies", () => {
    // Given / When
    const waves = groupCodegenWaves(catalog);
    const waveOf = (id: string): number => {
      const index = waves.findIndex((wave) => wave.some((entry) => entry.id === id));
      if (index === -1) throw new Error(`Missing catalog id ${id}`);
      return index;
    };

    // Then: later consumers wait for their inputs, and independent derived work shares a wave.
    expect(waveOf("php-msmtp-pins")).toBeLessThan(waveOf("service-type-reference"));
    expect(waveOf("tomcat-catalog")).toBeLessThan(waveOf("service-type-reference"));
    expect(waveOf("command-registry-manifest")).toBeLessThan(waveOf("command-reference"));
    expect(waveOf("command-registry-manifest")).toBeLessThan(waveOf("schema-snapshot"));
    expect(waveOf("bundled-plugins")).toBeLessThan(waveOf("schema-snapshot"));
    expect(waveOf("setup-plugin-flags")).toBeLessThan(waveOf("mcp-allowlist"));
    expect(waveOf("setup-plugin-flags")).toBeLessThan(waveOf("host-proxy-allowlist"));
    expect(waveOf("setup-plugin-flags")).toBeLessThan(waveOf("command-registry-manifest"));
    expect(waveOf("mcp-allowlist")).toBeLessThan(waveOf("host-proxy-allowlist"));
    expect(waveOf("mcp-allowlist")).toBeLessThan(waveOf("command-registry-manifest"));
    expect(waveOf("core-service-env-catalog")).toBeLessThan(waveOf("build-guide-scenarios"));
    expect(waveOf("core-service-env-catalog")).toBeLessThan(waveOf("mutagen-versions"));
    expect(waveOf("schema-deprecations")).toBeLessThan(waveOf("command-registry-manifest"));
    // The manifest builder imports the command graph, which reads the generated host-proxy allowlist.
    expect(waveOf("host-proxy-allowlist")).toBeLessThan(waveOf("command-registry-manifest"));
    expect(new Set(waves[0]?.map((entry) => entry.id))).toEqual(
      new Set(catalog.filter((entry) => (entry.dependsOn ?? []).length === 0).map((entry) => entry.id)),
    );
    expect(new Set(waves.flat().map((entry) => entry.id))).toEqual(new Set(catalog.map((entry) => entry.id)));
    expect(
      waves.every((wave) => {
        const indexes = wave.map((entry) => catalog.findIndex((candidate) => candidate.id === entry.id));
        return indexes.every((index, position) => position === 0 || index > (indexes[position - 1] ?? -1));
      }),
    ).toBe(true);
  });

  test("rejects unknown or cyclic codegen dependencies", () => {
    // Given
    const unknownDependency: CatalogEntry = {
      id: "broken",
      ownership: "derived",
      script: "missing.ts",
      workspace: "repo",
      dependsOn: ["does-not-exist"],
    };
    const cyclic: readonly CatalogEntry[] = [
      {
        id: "left",
        ownership: "derived",
        script: "left.ts",
        workspace: "repo",
        dependsOn: ["right"],
      },
      {
        id: "right",
        ownership: "derived",
        script: "right.ts",
        workspace: "repo",
        dependsOn: ["left"],
      },
    ];

    // When / Then
    expect(() => groupCodegenWaves([unknownDependency])).toThrow(/Unknown codegen dependency/);
    expect(() => groupCodegenWaves(cyclic)).toThrow(/Unresolvable codegen dependencies/);
  });

  test("imports without output or generator side effects", async () => {
    // Given
    const moduleUrls = ["codegen-catalog.ts", "codegen.ts"].map(
      (script) => pathToFileURL(resolve(repositoryRoot, "scripts", script)).href,
    );
    const children = moduleUrls.map((moduleUrl) =>
      Bun.spawn({
        cmd: [process.execPath, "-e", `await import(${JSON.stringify(moduleUrl)})`],
        cwd: resolve(repositoryRoot, "core"),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const timeout = setTimeout(() => {
      for (const child of children) child.kill();
    }, 8_000);

    try {
      // When
      const results = await Promise.all(
        children.map(async (child) => {
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          return { exitCode, stderr, stdout };
        }),
      );

      // Then
      expect(results).toEqual(moduleUrls.map(() => ({ exitCode: 0, stderr: "", stdout: "" })));
    } finally {
      clearTimeout(timeout);
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
    }
  });
});
