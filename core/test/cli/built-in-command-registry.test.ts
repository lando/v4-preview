import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { CommandAliasConflictError } from "@lando/sdk/errors";
import { resolveTopLevelAliases } from "../../src/cli/built-in-command-meta.ts";
import { CommandRegistrationError } from "../../src/cli/spec/command-spec.ts";

const coreRoot = resolve(import.meta.dirname, "../..");
const repoRoot = resolve(coreRoot, "..");
const registryPath = resolve(coreRoot, "src/cli/built-in-command-registry.ts");

type SyntheticRegistration = {
  readonly spec: { readonly id: string; readonly aliases?: ReadonlyArray<string> };
};

type SyntheticIndex = {
  readonly entries: ReadonlyArray<SyntheticRegistration>;
  readonly byToken: ReadonlyMap<string, SyntheticRegistration>;
};

const isRegistryBuilder = (
  value: unknown,
): value is (registrations: ReadonlyArray<readonly [string, SyntheticRegistration]>) => SyntheticIndex =>
  typeof value === "function";

const syntheticRegistration = (id: string, aliases: ReadonlyArray<string> = []): SyntheticRegistration => ({
  spec: { id, aliases },
});

describe("built-in command registry contract", () => {
  test("one catalog owns canonical lazy executable specs and pure metadata", async () => {
    // Given: the canonical built-in command registry module on disk.
    const registryFile = Bun.file(registryPath);

    // When: the registry module is loaded.
    const exists = await registryFile.exists();
    const registrySource = readFileSync(registryPath, "utf-8");

    // Then: every canonical command is uniquely owned, lazily loaded, and its projections agree.
    expect(exists, "built-in-command-registry.ts must own the canonical command universe").toBe(true);
    expect(registrySource).not.toMatch(/^\s*import\s+.*["']\.\/command-specs\//m);
    const registry = await import("../../src/cli/built-in-command-registry.ts");
    const entries = registry.builtInCommandEntries;
    const canonicalIds = entries.map((entry) => entry.id);

    expect(new Set(canonicalIds).size).toBe(canonicalIds.length);
    expect(canonicalIds).toEqual([...canonicalIds].sort((left, right) => left.localeCompare(right)));
    for (const [key, entry] of Object.entries(registry.builtInCommandCatalog)) {
      expect(key).toBe(entry.id);
      expect(registry.resolveBuiltInCommand(entry.id)).toBe(entry);
      expect(Object.keys(entry).sort()).toEqual(["id", "load", "meta"]);
      for (const alias of resolveTopLevelAliases(entry.meta)) {
        expect(registry.resolveBuiltInCommand(alias), `${alias} must resolve to ${entry.id}`).toBe(entry);
      }
    }

    expect(registry.unavailableBuiltInCommandIds).toEqual(["meta:events:follow"]);
    expect(entries.filter((entry) => entry.meta.unavailable !== undefined).map((entry) => entry.id)).toEqual([
      ...registry.unavailableBuiltInCommandIds,
    ]);
    expect(
      entries.filter((entry) => entry.meta.embeddingExempt !== undefined).map((entry) => entry.id),
    ).toEqual([
      "apps:create",
      "apps:init",
      "apps:workspace:export",
      "meta:install",
      "meta:setup",
      "meta:shellenv",
      "meta:snapshots:forget",
      "meta:templates:trust",
      "meta:uninstall",
    ]);
    for (const entry of entries.filter((candidate) => candidate.meta.embeddingExempt !== undefined)) {
      expect(entry.meta.embeddingExempt?.reason.length).toBeGreaterThan(0);
      expect(entry.meta.embeddingExempt?.remediation.length).toBeGreaterThan(0);
    }
  });

  test("workspace commands are hidden aliases of their canonical ids", async () => {
    const registry = await import("../../src/cli/built-in-command-registry.ts");

    expect(registry.resolveBuiltInCommand("workspace:budget")?.id).toBe("apps:workspace:budget");
    expect(registry.resolveBuiltInCommand("workspace:create")?.id).toBe("apps:workspace:create");
    expect(registry.resolveBuiltInCommand("workspace:export")?.id).toBe("apps:workspace:export");
    expect(registry.resolveBuiltInCommand("workspace:fetch")?.id).toBe("apps:workspace:fetch");
    expect(registry.resolveBuiltInCommand("workspace:list")?.id).toBe("apps:workspace:list");
    expect(registry.resolveBuiltInCommand("workspace:remove")?.id).toBe("apps:workspace:remove");
    expect(registry.resolveBuiltInCommand("workspace:start")?.id).toBe("apps:workspace:start");
    expect(registry.resolveBuiltInCommand("workspace:status")?.id).toBe("apps:workspace:status");
    expect(registry.resolveBuiltInCommand("workspace:stop")?.id).toBe("apps:workspace:stop");
    for (const [id, bootstrap] of [
      ["apps:workspace:budget", "minimal"],
      ["apps:workspace:create", "app"],
      ["apps:workspace:export", "minimal"],
      ["apps:workspace:fetch", "minimal"],
      ["apps:workspace:list", "minimal"],
      ["apps:workspace:remove", "app"],
      ["apps:workspace:start", "app"],
      ["apps:workspace:status", "provider"],
      ["apps:workspace:stop", "app"],
    ] as const) {
      const meta = registry.builtInCommandCatalog[id]?.meta;
      expect(meta?.hidden, id).toBe(true);
      expect(meta?.bootstrap, id).toBe(bootstrap);
      expect(meta?.appIndependent, id).toBe(true);
    }
  });

  test("registry construction rejects mismatched keys and duplicate token ownership", async () => {
    // Given: synthetic registrations covering every invalid ownership shape.
    const registry = await import("../../src/cli/built-in-command-registry.ts");
    const buildIndex = Reflect.get(registry, "buildBuiltInCommandIndex");

    // When: the registry constructor is selected.
    const isBuilder = isRegistryBuilder(buildIndex);

    // Then: key/spec mismatches and every token collision are rejected at construction.
    expect(isBuilder, "built-in registry must expose its construction validator").toBe(true);
    if (!isBuilder) return;
    expect(() => buildIndex([["app:wrong", syntheticRegistration("app:right")]])).toThrow(
      CommandRegistrationError,
    );
    expect(() =>
      buildIndex([
        ["app:one", syntheticRegistration("app:one")],
        ["app:one", syntheticRegistration("app:one")],
      ]),
    ).toThrow(CommandAliasConflictError);
    expect(() =>
      buildIndex([
        ["app:one", syntheticRegistration("app:one", ["shared"])],
        ["app:two", syntheticRegistration("app:two", ["shared"])],
      ]),
    ).toThrow(CommandAliasConflictError);
    expect(() =>
      buildIndex([
        ["app:one", syntheticRegistration("app:one", ["app:two"])],
        ["app:two", syntheticRegistration("app:two")],
      ]),
    ).toThrow(CommandAliasConflictError);
  });

  test("help, schema, MCP, and input parsing project from pure metadata and the lazy registry", () => {
    // Given: help, schema, MCP allowlist, and command-input consumers.
    const consumers = [
      "src/cli/command-input.ts",
      "src/cli/help-dispatch.ts",
      "../scripts/build-schema-snapshot.ts",
      "../scripts/build-mcp-allowlist.ts",
    ].map((path) => readFileSync(resolve(coreRoot, path), "utf-8"));

    // When: their metadata/registry dependencies are inspected.
    const catalogConsumers = consumers.filter(
      (source) => source.includes("built-in-command-meta") || source.includes("built-in-command-registry"),
    );

    // Then: all projections use the single metadata/registry source without legacy OCLIF shims.
    expect(catalogConsumers).toHaveLength(consumers.length);
    expect(consumers.every((source) => !source.includes("oclif/compiled-commands"))).toBe(true);
  });

  test("native execution dispatches resolved catalog entries declaratively without hardcoded command switches", () => {
    // Given: only the executable runCompiledCli body, excluding imports.
    const source = readFileSync(resolve(coreRoot, "src/cli/run.ts"), "utf-8");
    const functionStart = source.indexOf("const runCompiledCli =");
    const functionEnd = source.indexOf("\n};", functionStart);
    const body = source.slice(functionStart, functionEnd);

    // When: the unavailable gate and catalog execution call site are located.
    const unavailableGate = body.indexOf("entry.meta.unavailable !== undefined");
    const catalogExecution = body.indexOf("runBuiltInCommand(entry, tokens, {");

    // Then: unavailable entries fail before execution and implemented entries dispatch via one entry point.
    expect(functionStart).toBeGreaterThanOrEqual(0);
    expect(functionEnd).toBeGreaterThan(functionStart);
    expect(unavailableGate).toBeGreaterThanOrEqual(0);
    expect(catalogExecution).toBeGreaterThan(unavailableGate);
    expect(body).not.toContain("dispatchAppCommand");
    expect(body).not.toContain("dispatchAppsCommand");
    expect(body).not.toContain("dispatchMetaCommand");
    expect(body).not.toContain("runNativeOnlyBuiltIn");
    expect([...source.matchAll(/case\s+"(?:app|apps|meta):/g)]).toEqual([]);
  });

  test("legacy dual-dispatch parity assets are absent", () => {
    // Given: the source-vs-compiled parity layer retired when the CLI collapsed to one engine.
    const legacyPaths = [
      "core/test/cli/parity",
      "core/test/cli/parity/dispatch-parity.test.ts",
      "core/test/cli/parity/normalize.test.ts",
      "core/test/cli/parity/normalize.ts",
      "core/test/cli/parity/oclif-static-probe.ts",
      "core/test/cli/dispatch-unification-spike.test.ts",
      "core/test/cli/bootstrap-lifecycle-parity.test.ts",
      "core/test/cli/dual-dispatch-parity.test.ts",
      "core/test/cli/apps-list-path-parity.test.ts",
    ] as const;

    // When: every legacy path is resolved against the repository root.
    const surviving = legacyPaths.filter((path) => existsSync(resolve(repoRoot, path)));

    // Then: none of the known dual-path assets can silently return.
    expect(surviving, "legacy dual-dispatch parity assets must be deleted, not disabled").toEqual([]);
  });
});
