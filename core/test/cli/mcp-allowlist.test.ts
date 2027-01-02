import { describe, expect, test } from "bun:test";
import {
  MCP_ALLOWLIST_FORBIDDEN_IDS,
  MCP_NEVER_ALLOWED_IDS,
  assertMcpAllowlistSafe,
  computeMcpDefaultAllowlist,
  isMcpAllowlistForbidden,
  isMcpNeverAllowed,
} from "@lando/mcp/allowlist";
import { buildCatalog, computeEffectiveAllowlist } from "@lando/mcp/catalog";
import { MCP_DEFAULT_ALLOWLIST } from "@lando/mcp/generated-allowlist";
import { type McpCommandSpec, deriveToolInputSchema, validateToolInput } from "@lando/mcp/registry";
import { McpAllowlistConflictError, McpToolInputError } from "@lando/sdk/errors";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { type DestructivePolicy, destructivePolicyOf } from "../../src/cli/destructive-policy.ts";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

const EXPECTED_DEFAULT_ALLOWLIST = [
  "app:check",
  "app:checkpoint:create",
  "app:checkpoint:list",
  "app:config:describe",
  "app:config:get",
  "app:config:lint",
  "app:config:view",
  "app:exec",
  "app:info",
  "app:logs",
  "app:restart",
  "app:start",
  "app:stop",
  "app:storage:list",
  "app:worktree:list",
  "apps:list",
  "apps:scratch:list",
  "db:snapshots",
  "github-actions:list",
  "github-actions:plan",
  "meta:doctor",
  "meta:recipes:describe",
  "meta:recipes:list",
  "meta:recipes:validate",
  "meta:templates:list",
  "meta:templates:validate",
  "meta:version",
  "schedule:list",
];

const specFor = (id: string): LandoCommandSpec => {
  const spec = loadedBuiltIns.find((entry) => entry.spec.id === id)?.spec;
  if (spec === undefined) throw new Error(`No landoSpec for command id ${id}`);
  return spec;
};

const mcpSpecFor = (id: string): Pick<McpCommandSpec, "id" | "mcpAllowed"> => {
  const spec =
    mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.find((entry) => entry.spec.id === id)?.spec ??
    BUNDLED_COMMAND_DESCRIPTORS.find((entry) => entry.id === id);
  if (spec === undefined) throw new Error(`No MCP registry spec for tool id ${id}`);
  return spec;
};

describe("MCP allowlist forbidden-id guard", () => {
  test("flags the explicitly destructive ids", () => {
    for (const id of ["app:destroy", "apps:poweroff", "meta:uninstall", "db:creds:apply"]) {
      expect(isMcpAllowlistForbidden(id)).toBe(true);
      expect(MCP_ALLOWLIST_FORBIDDEN_IDS).toContain(id);
    }
  });

  test("flags every plugin mutation id", () => {
    for (const id of ["meta:plugin:add", "meta:plugin:remove", "meta:plugin:trust"]) {
      expect(isMcpAllowlistForbidden(id)).toBe(true);
    }
  });

  test("CLI-only commands stay out of MCP even if self-allowed", () => {
    for (const id of ["db:creds:apply", "meta:templates:trust", "meta:snapshots:forget"]) {
      expect(isMcpAllowlistForbidden(id)).toBe(true);
      expect(isMcpNeverAllowed(id)).toBe(true);
      expect(MCP_NEVER_ALLOWED_IDS.has(id)).toBe(true);
      expect(MCP_DEFAULT_ALLOWLIST).not.toContain(id);
      expect(computeMcpDefaultAllowlist([{ id, mcpAllowed: true, destructive: "always" }])).toEqual([]);
      const catalog = buildCatalog({
        builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
        commandEntries: [],
        effective: computeEffectiveAllowlist({ defaults: [], allow: [id] }),
      });
      expect(catalog.tools.map((tool) => tool.commandId)).not.toContain(id);
    }
  });

  test.each([
    "apps:workspace:budget",
    "apps:workspace:create",
    "apps:workspace:export",
    "apps:workspace:fetch",
    "apps:workspace:list",
    "apps:workspace:remove",
    "apps:workspace:start",
    "apps:workspace:status",
    "apps:workspace:stop",
  ])("%s is never allowed and stays out of MCP even when explicitly allowed", (id) => {
    const { ids } = computeEffectiveAllowlist({ defaults: [], allow: [id, "app:info"] });
    expect([...ids]).toEqual(["app:info"]);
  });

  test("does not flag read-only / lateral ids", () => {
    for (const id of ["app:info", "app:logs", "apps:list", "meta:version"]) {
      expect(isMcpAllowlistForbidden(id)).toBe(false);
    }
  });
});

describe("assertMcpAllowlistSafe", () => {
  const makeSpec = (
    id: string,
    mcpAllowed: boolean | undefined,
    destructive?: DestructivePolicy,
  ): Pick<LandoCommandSpec, "id"> & {
    readonly mcpAllowed?: boolean;
    readonly destructive?: DestructivePolicy;
  } => ({
    id,
    ...(mcpAllowed === undefined ? {} : { mcpAllowed }),
    ...(destructive === undefined ? {} : { destructive }),
  });

  test("rejects a destructive built-in that self-allows", () => {
    expect(() => assertMcpAllowlistSafe(makeSpec("app:destroy", true, "always"))).toThrow(
      McpAllowlistConflictError,
    );
    // The forbidden-id policy layer refuses self-allowance even without a declaration.
    expect(() => assertMcpAllowlistSafe(makeSpec("app:destroy", true))).toThrow(McpAllowlistConflictError);
    expect(() => assertMcpAllowlistSafe(makeSpec("meta:plugin:add", true))).toThrow(
      McpAllowlistConflictError,
    );
  });

  test("rejects app config write-capable variants that self-allow", () => {
    expect(() => assertMcpAllowlistSafe(makeSpec("app:config:set", true))).toThrow(McpAllowlistConflictError);
  });

  test("rejects a self-allowed app config umbrella before MCP projection replacement", () => {
    expect(() => mcpRegistryFromBuiltIns([{ spec: { ...specFor("app:config"), mcpAllowed: true } }])).toThrow(
      McpAllowlistConflictError,
    );
  });

  test("sources:gc is destructive like snapshots:gc and must not self-allow", () => {
    const sources = specFor("meta:sources:gc");
    const snapshots = specFor("meta:snapshots:gc");
    expect(sources.flags?.yes).toBeDefined();
    expect(snapshots.flags?.yes).toBeDefined();
    expect(sources.flags?.prune).toBeDefined();
    expect(() => assertMcpAllowlistSafe({ ...sources, mcpAllowed: true })).toThrow(McpAllowlistConflictError);
    expect(MCP_DEFAULT_ALLOWLIST).not.toContain("meta:sources:gc");
  });

  test("allows a destructive command that does not self-allow", () => {
    expect(() => assertMcpAllowlistSafe(makeSpec("app:destroy", false, "always"))).not.toThrow();
    expect(() => assertMcpAllowlistSafe(makeSpec("app:destroy", undefined, "always"))).not.toThrow();
  });

  test("allows a safe command that self-allows", () => {
    expect(() => assertMcpAllowlistSafe(makeSpec("app:info", true))).not.toThrow();
  });
});

const bundledSpecs = BUNDLED_COMMAND_DESCRIPTORS.map(({ destructive: declared, ...descriptor }) => {
  const destructive = destructivePolicyOf(declared);
  return destructive === undefined ? descriptor : { ...descriptor, destructive };
});

describe("MCP default allowlist derivation", () => {
  test.each([
    ["app:start", "web", true],
    ["app:info", "web", true],
    ["app:start", "restore-point", ["point-1"]],
    ["app:restart", "restore-point", ["point-1"]],
    ["app:rebuild", "restore-point", ["point-1"]],
  ] as const)("%s keeps --%s out of MCP tool inputs", (id, flag, value) => {
    const spec = specFor(id);
    expect(spec.flags?.[flag]).toBeDefined();
    const tool = mcpRegistryFromBuiltIns([{ spec }]).commandEntries[0]?.spec;
    if (tool === undefined) throw new Error(`Missing MCP tool for ${id}`);

    expect(deriveToolInputSchema(tool)).not.toHaveProperty(["properties", "flags", "properties", flag]);
    expect(() => validateToolInput(tool, { flags: { [flag]: value } })).toThrow(McpToolInputError);
    expect(validateToolInput(tool, { flags: { service: ["api"] } }).flags).toEqual({ service: ["api"] });
  });

  test.each([
    ["meta:config", undefined],
    ["meta:global:config", undefined],
    ["meta:global:config:set", ["key", "value"]],
  ] as const)("%s accepts positional config values but not file input in MCP", (id, required) => {
    const tool = mcpRegistryFromBuiltIns([{ spec: specFor(id) }]).commandEntries[0]?.spec;
    if (tool === undefined) throw new Error(`Missing MCP tool for ${id}`);
    const schema = deriveToolInputSchema(tool);
    const args = { ...(required === undefined ? { subcommand: "set" } : {}), key: "name", value: "demo" };

    expect(schema).toMatchObject({
      properties: {
        args: { properties: { key: { type: "string" }, value: { type: "string" } } },
        flags: { additionalProperties: false, properties: { type: { type: "string" } } },
      },
    });
    expect(schema).not.toHaveProperty("properties.flags.properties.value-file");
    if (required === undefined) {
      expect(schema).not.toHaveProperty("properties.args.required");
    } else {
      expect(schema).toHaveProperty("properties.args.required", required);
    }
    expect(validateToolInput(tool, { args }).args).toEqual(args);
    expect(() => validateToolInput(tool, { args, flags: { "value-file": "unused" } })).toThrow(
      McpToolInputError,
    );
  });

  test.each(["meta:global:disable", "meta:global:reconcile"])(
    "explicitly allowed %s reports destructive cleanup with invocation-only acknowledgement",
    (id) => {
      const registry = mcpRegistryFromBuiltIns(loadedBuiltIns);
      const catalog = buildCatalog({
        builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
        commandEntries: registry.commandEntries,
        effective: computeEffectiveAllowlist({ defaults: MCP_DEFAULT_ALLOWLIST, allow: [id] }),
      });
      expect(MCP_DEFAULT_ALLOWLIST).not.toContain(id);
      expect(catalog.tools.find((tool) => tool.commandId === id)).toMatchObject({
        destructive: true,
        inputSchema: {
          properties: {
            flags: {
              properties: { "allow-disruption": { type: "boolean" } },
            },
          },
        },
      });
      expect(specFor(id).flags?.yes).toBeUndefined();
      expect(() => assertMcpAllowlistSafe({ ...specFor(id), mcpAllowed: true })).toThrow(
        McpAllowlistConflictError,
      );
    },
  );

  test("derives exactly the shipped opt-ins, sorted", () => {
    const specs = [
      ...mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.map((entry) => entry.spec),
      ...bundledSpecs,
    ];
    expect([...computeMcpDefaultAllowlist(specs)]).toEqual([...EXPECTED_DEFAULT_ALLOWLIST]);
  });

  test("the generated cache matches the live derivation (no drift)", () => {
    const specs = [
      ...mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.map((entry) => entry.spec),
      ...bundledSpecs,
    ];
    expect([...MCP_DEFAULT_ALLOWLIST]).toEqual([...computeMcpDefaultAllowlist(specs)]);
  });

  test("every opt-in command actually declares mcpAllowed", () => {
    for (const id of EXPECTED_DEFAULT_ALLOWLIST) {
      expect(mcpSpecFor(id).mcpAllowed).toBe(true);
    }
  });

  test.each([
    ["app:checkpoint:restore", true],
    ["app:checkpoint:remove", true],
    ["app:checkpoint:prune", true],
    ["app:worktree:create", false],
    ["app:worktree:destroy", true],
  ] as const)("%s is exposed only after a host explicitly allows it", (id, destructive) => {
    const { commandEntries } = mcpRegistryFromBuiltIns(loadedBuiltIns);
    const catalog = (allow: readonly string[]) =>
      buildCatalog({
        builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
        commandEntries,
        effective: computeEffectiveAllowlist({ defaults: MCP_DEFAULT_ALLOWLIST, allow }),
      });
    expect(catalog([]).tools.find((tool) => tool.commandId === id)).toBeUndefined();
    const allowed = catalog([id]).tools.find((tool) => tool.commandId === id);
    expect(allowed?.commandId).toBe(id);
    expect(allowed?.destructive === true).toBe(destructive);
  });

  test("projects read-only app config tools without exposing the unsafe umbrella", () => {
    expect(specFor("app:config").mcpAllowed).toBeUndefined();
    expect(mcpSpecFor("app:config:get").id).toBe("app:config:get");
    expect(mcpSpecFor("app:config:view").id).toBe("app:config:view");
    expect(
      mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.filter(
        ({ spec }) => spec.id === "app:config:describe",
      ),
    ).toHaveLength(1);
    expect(MCP_DEFAULT_ALLOWLIST).not.toContain("app:config");
  });

  test("keeps the large template description preview explicit-only", () => {
    expect(mcpSpecFor("meta:templates:validate").mcpAllowed).toBe(true);
    expect(mcpSpecFor("meta:templates:describe").mcpAllowed).toBeUndefined();
    expect(MCP_DEFAULT_ALLOWLIST).not.toContain("meta:templates:describe");
    expect(MCP_DEFAULT_ALLOWLIST).not.toContain("apps:create");
  });

  test("no destructive id is in the default allowlist", () => {
    for (const id of MCP_DEFAULT_ALLOWLIST) {
      expect(isMcpAllowlistForbidden(id)).toBe(false);
    }
  });
});
