import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";

import {
  McpListResultSchema,
  buildMcpListResult,
  renderMcpListResult,
} from "../../../../src/cli/commands/meta/mcp-list.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../../../src/cli/commands/meta/mcp-registry";

describe("buildMcpListResult", () => {
  test("lists default-allowed commands sorted by id", () => {
    // Given: two default-allowed command entries in non-sorted order.
    const input = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: ["app:info", "meta:version"],
      commandEntries: [
        { spec: { id: "meta:version", summary: "Show version" } },
        { spec: { id: "app:info", summary: "Show app info" } },
      ],
    };

    // When: building the MCP list result.
    const result = buildMcpListResult(input);

    // Then: default tools are sorted and carry default provenance.
    expect(result.tools).toEqual([
      { id: "app:info", summary: "Show app info", source: "default", destructive: false },
      { id: "meta:version", summary: "Show version", source: "default", destructive: false },
    ]);
  });

  test("reports allow, deny, combined default+allow, and tooling provenance", () => {
    // Given: defaults, explicit allow/deny lists, and optional tooling entries.
    const commandEntries = [
      { spec: { id: "app:info", summary: "Show app info" } },
      { spec: { id: "app:logs", summary: "Show logs" } },
    ];
    const toolingEntries = [{ kind: "tooling" as const, spec: { id: "tool:x", summary: "x" } }];

    // When: an extra command is allowed.
    const allowed = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: ["app:info"],
      commandEntries,
      allow: ["app:logs"],
    });

    // Then: each tool has the source that admitted it.
    expect(allowed.tools).toEqual([
      { id: "app:info", summary: "Show app info", source: "default", destructive: false },
      { id: "app:logs", summary: "Show logs", source: "allow", destructive: false },
    ]);

    // When: a default id is denied.
    const denied = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: ["app:info"],
      commandEntries,
      deny: ["app:info"],
    });

    // Then: deny wins and removes it.
    expect(denied.tools).toEqual([]);

    // When: tooling entries are requested.
    const withTooling = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: [],
      commandEntries,
      toolingEntries,
      tooling: true,
    });

    // Then: tooling entries are listed with tooling provenance.
    expect(withTooling.tools).toEqual([
      { id: "tool:x", summary: "x", source: "tooling", destructive: false },
    ]);

    // When: tooling entries are not requested.
    const withoutTooling = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: [],
      commandEntries,
      toolingEntries,
      tooling: false,
    });

    // Then: tooling entries are absent.
    expect(withoutTooling.tools).toEqual([]);

    // When: an id is both defaulted and explicitly allowed.
    const combined = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: ["app:info"],
      commandEntries,
      allow: ["app:info"],
    });

    // Then: provenance includes both parts in stable order.
    expect(combined.tools).toEqual([
      { id: "app:info", summary: "Show app info", source: "default+allow", destructive: false },
    ]);
  });

  test("reports destructive for built-in entries, not only plugin entries", () => {
    const result = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: [],
      commandEntries: [{ spec: { id: "app:share:stop", summary: "Stop a tunnel", destructive: "mcp-only" } }],
      allow: ["app:share:stop"],
    });
    expect(result.tools).toEqual([
      { id: "app:share:stop", summary: "Stop a tunnel", source: "allow", destructive: true },
    ]);
    expect(renderMcpListResult(result)).toContain("app:share:stop\tallow\tdestructive\tStop a tunnel");
  });

  test("emits schema-valid results and supports arbitrary generation", () => {
    // Given: a generated result and a built result.
    const arbitrary = Arbitrary.schema(McpListResultSchema);
    const sample = Effect.runSync(Arbitrary.sampleEffect(arbitrary, { count: 1, seed: 398 }))[0];
    if (sample === undefined) throw new Error("expected sample");
    const result = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: ["app:info"],
      commandEntries: [{ spec: { id: "app:info", summary: "Show app info" } }],
    });

    // When: both values cross the schema boundary.
    const decode = Schema.decodeUnknownSync(McpListResultSchema);

    // Then: the hand-built result decodes and Arbitrary.make stays usable.
    expect(decode(result)).toEqual(result);
    expect(decode(sample)).toEqual(sample);
  });
});

describe("renderMcpListResult", () => {
  test("renders excluded plugin diagnostics alongside the tool listing", () => {
    const result = buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      defaultAllowlist: [],
      commandEntries: [],
      diagnostics: [
        { _tag: "McpAllowlistConflictError", message: "fixture:inspect requires explicit allowance" },
      ],
    });
    expect(renderMcpListResult(result)).toContain(
      "McpAllowlistConflictError: fixture:inspect requires explicit allowance",
    );
  });
  test("renders a tab-separated plain fallback", () => {
    // Given: a result with one tool.
    const result = {
      tools: [{ id: "app:info", summary: "Show app info", source: "default", destructive: false }],
      diagnostics: [],
    };

    // When: rendering without a decorated context.
    const output = renderMcpListResult(result);

    // Then: the output is stable, tab-separated text.
    expect(output).toBe("tool\tsource\tdestructive\tsummary\napp:info\tdefault\t-\tShow app info");
  });

  test("renders a friendly empty plain message", () => {
    // Given: an empty result.
    const result = { tools: [], diagnostics: [] };

    // When: rendering without a decorated context.
    const output = renderMcpListResult(result);

    // Then: users get a friendly empty state.
    expect(output).toBe("(no MCP tools)");
  });
});
