import { expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { buildCatalog, computeEffectiveAllowlist, makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { dispatchTool } from "@lando/mcp/dispatch";
import { type McpCommandEntry, validateToolInput } from "@lando/mcp/registry";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { McpToolInputError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { buildMcpListResult } from "../../src/cli/commands/meta/mcp-list";
import { listMcpCatalog } from "../../src/cli/commands/meta/mcp-list-catalog";
import { mcpRegistryWithPlugins } from "../../src/cli/commands/meta/mcp-plugins";
import {
  MCP_BUILT_IN_COMMAND_FACTS,
  defaultIdsOf,
  knownIdsOf,
  mcpRegistryWithToolingEntries,
  validateMcpAllowlistIds,
} from "../../src/cli/commands/meta/mcp-registry";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { emptyToolingInput } from "../_support/tooling-input";
import { bundledMcpRegistry, pluginFixtureGraph } from "./plugin-fixture";

const spec: ExecutableCommandSpec = {
  id: "fixture:inspect",
  namespace: "fixture",
  bootstrap: "app",
  resultSchema: Schema.String,
  run: () => Effect.succeed("inspected"),
};

const allowing = (...allow: string[]) => makeMcpAllowPolicy({ defaults: [], allow });

const registryFor = (command = spec, options: Parameters<typeof pluginFixtureGraph>[1] = {}) =>
  mcpRegistryWithPlugins({ commandEntries: [] }, allowing(command.id)).pipe(
    Effect.provideService(PluginContributionGraph, pluginFixtureGraph(command, options)),
    Effect.provide(RedactionService.layer),
  );

test("bundled db:snapshots defaults and explicit db:export validate and list", async () => {
  const registry = await Effect.runPromise(bundledMcpRegistry().pipe(Effect.provide(RedactionService.layer)));
  await Effect.runPromise(
    validateMcpAllowlistIds({ allow: ["db:export"], deny: [], tooling: false }, knownIdsOf(registry)),
  );
  const result = buildMcpListResult({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    ...registry,
    defaultAllowlist: defaultIdsOf(registry),
    allow: ["db:export"],
  });
  expect(result.tools).toContainEqual(
    expect.objectContaining({
      id: "db:snapshots",
      source: "default",
      plugin: { name: "@lando/sql", source: "bundled", provenance: "bundled" },
    }),
  );
  expect(result.tools).toContainEqual(
    expect.objectContaining({ id: "db:export", source: "allow", destructive: true }),
  );
});

const flagInputNames = (inputSchema: unknown): ReadonlyArray<string> => {
  const flags = Schema.decodeUnknownSync(
    Schema.Struct({
      properties: Schema.Struct({
        flags: Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
      }),
    }),
  )(inputSchema).properties.flags.properties;
  return Object.keys(flags);
};

test("Lando output-selection switches never enter any built-in or bundled plugin tool schema", async () => {
  const registry = await Effect.runPromise(bundledMcpRegistry().pipe(Effect.provide(RedactionService.layer)));
  const ids = registry.commandEntries.map(({ spec }) => spec.id);
  const catalog = buildCatalog({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    commandEntries: registry.commandEntries,
    effective: computeEffectiveAllowlist({ defaults: [], allow: ids }),
  });
  expect(catalog.tools.map(({ toolId }) => toolId).sort()).toEqual(ids.sort());
  for (const tool of catalog.tools) {
    for (const key of ["format", "json", "jq"]) {
      expect(flagInputNames(tool.inputSchema), tool.toolId).not.toContain(key);
    }
  }
});

test("a plugin's format and json flags read Lando's selection, so its tool rejects them as input", async () => {
  // Given: a plugin command that declares the format and json flags Lando fills on the CLI.
  const registry = await Effect.runPromise(
    registryFor({
      ...spec,
      flags: {
        format: { type: "string", description: "Lando's result format." },
        json: { type: "boolean" },
        depth: { type: "number", valueType: "integer" },
      },
    }),
  );
  const [entry] = registry.commandEntries;
  if (entry === undefined) throw new Error("expected the fixture command");

  // When: the catalog projects the tool and a client sends format anyway.
  const catalog = buildCatalog({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    commandEntries: registry.commandEntries,
    effective: computeEffectiveAllowlist({ defaults: [], allow: [spec.id] }),
  });
  const rejected = Effect.runSync(
    Effect.flip(
      Effect.try({
        try: () => validateToolInput(entry.spec, { flags: { format: "json" } }),
        catch: (error) => error,
      }),
    ),
  );

  // Then: only the command's own flag is input, and format is an unknown flag.
  expect(flagInputNames(catalog.tools[0]?.inputSchema)).toEqual(["depth"]);
  expect(rejected).toBeInstanceOf(McpToolInputError);
  expect(rejected).toMatchObject({ path: "flags.format" });
});

test("external mcpAllowed commands need explicit allowance", async () => {
  const registry = await Effect.runPromise(registryFor());
  const input = {
    ...registry,
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    defaultAllowlist: defaultIdsOf(registry),
  };
  expect(buildMcpListResult(input).tools).toEqual([]);
  expect(buildMcpListResult({ ...input, allow: [spec.id] }).tools).toContainEqual(
    expect.objectContaining({
      id: spec.id,
      plugin: { name: "@example/mcp", source: "external", provenance: "user" },
      source: "allow",
    }),
  );
});

test("external replacement cannot inherit the bundled db:snapshots default", async () => {
  const registry = await Effect.runPromise(registryFor({ ...spec, id: "db:snapshots", namespace: "db" }));
  expect(defaultIdsOf(registry)).not.toContain("db:snapshots");
  expect(
    buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...registry,
      defaultAllowlist: defaultIdsOf(registry),
    }).tools,
  ).toEqual([]);
});

test("a destructive declaration conflicts with self-allow but stays explicitly allowable", async () => {
  const registry = await Effect.runPromise(registryFor(spec, { source: "bundled", destructive: true }));
  const result = buildMcpListResult({
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    ...registry,
    defaultAllowlist: defaultIdsOf(registry),
  });
  expect(result.tools).toEqual([]);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ _tag: "McpAllowlistConflictError" }));
  await Effect.runPromise(
    validateMcpAllowlistIds({ allow: [spec.id], deny: [], tooling: false }, knownIdsOf(registry)),
  );
  expect(
    buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...registry,
      defaultAllowlist: [],
      allow: [spec.id],
    }).tools[0]?.destructive,
  ).toBe(true);
});

test("deny wins over a plugin's explicit allow", async () => {
  const registry = await Effect.runPromise(registryFor());
  expect(
    buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...registry,
      defaultAllowlist: [],
      allow: [spec.id],
      deny: [spec.id],
    }).tools,
  ).toEqual([]);
});

test("invalid loaded specs are excluded with diagnostics and an allowance for them stays pending", async () => {
  const registry = await Effect.runPromise(registryFor({ ...spec, namespace: "different" }));
  expect(registry.commandEntries).toEqual([]);
  expect(registry.diagnostics).toContainEqual(
    expect.objectContaining({ _tag: "PluginDescriptorMismatchError" }),
  );
  const pending = await Effect.runPromise(
    validateMcpAllowlistIds({ allow: [spec.id], deny: [], tooling: false }, knownIdsOf(registry)),
  );
  expect(pending).toEqual([spec.id]);
  expect(
    buildMcpListResult({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...registry,
      defaultAllowlist: [],
      allow: [spec.id],
    }).tools,
  ).toEqual([]);
});

test("a failing loader is excluded and reported without losing sibling commands", async () => {
  const graph = pluginFixtureGraph(spec);
  const candidate = graph.commands[0];
  if (candidate === undefined) throw new Error("Missing candidate");
  const broken = {
    ...candidate,
    id: "fixture:broken",
    descriptor: { ...candidate.descriptor, id: "fixture:broken" },
    load: async () => {
      throw new Error("fixture loader failed");
    },
  };
  const registry = await Effect.runPromise(
    mcpRegistryWithPlugins({ commandEntries: [] }, allowing("fixture:broken", spec.id)).pipe(
      Effect.provideService(PluginContributionGraph, { ...graph, commands: [broken, candidate] }),
      Effect.provide(RedactionService.layer),
    ),
  );
  expect(registry.commandEntries.map((entry) => entry.spec.id)).toEqual([spec.id]);
  expect(registry.diagnostics).toContainEqual(expect.objectContaining({ _tag: "PluginLoadError" }));
});

test("a plugin id that spells a built-in alias never enters the MCP registry", async () => {
  // Given a plugin whose canonical id is the built-in alias recipes:list
  // When the MCP registry admits plugin commands
  const registry = await Effect.runPromise(
    registryFor({ ...spec, id: "recipes:list", namespace: "recipes" }),
  );
  // Then dispatch's owner, the built-in, keeps the token from it
  expect(knownIdsOf(registry).has("recipes:list")).toBe(false);
});

test("an internal or disabled task keeps its id from a same-id plugin in mcp --list", async () => {
  // Given a plugin app:deploy and an app whose deploy task is internal, so never a tool
  const plugin = await Effect.runPromise(registryFor({ ...spec, id: "app:deploy", namespace: "app" }));
  const registry = mcpRegistryWithToolingEntries(plugin, [
    {
      id: "app:deploy",
      summary: "Internal deploy",
      _tag: "Ready",
      sourceKind: "tooling",
      visibility: "internal",
      input: emptyToolingInput(),
    },
  ]);
  // When the list projects with tooling on
  const listing = await Effect.runPromise(
    listMcpCatalog(registry, { allow: ["app:deploy"], deny: [], tooling: true }, []).pipe(
      Effect.provideService(CliInvocation, {
        cwd: process.cwd(),
        env: {},
        io: createBufferedRendererIO(),
        setExitCode: () => undefined,
      }),
    ),
  );
  // Then the plugin is no tool, as dispatch runs the task for app:deploy
  expect(listing.tools).toEqual([]);
});

const tether = "app:remote:tether";

test("a plugin declaring app:remote:tether is never admitted to the MCP registry", async () => {
  // Given a plugin that declares tether as an MCP-allowed command
  // When the MCP registry admits plugin commands
  const registry = await Effect.runPromise(registryFor({ ...spec, id: tether, namespace: "app" }));
  // Then tether is absent and the refusal is reported
  expect(knownIdsOf(registry).has(tether)).toBe(false);
  expect(registry.diagnostics).toContainEqual(
    expect.objectContaining({ _tag: "McpAllowlistConflictError", message: expect.stringContaining(tether) }),
  );
});

test("the bundled db:creds:apply owner stays out of MCP without a conflict diagnostic", async () => {
  // Given the bundled SQL plugin, which declares db:creds:apply without asking for MCP exposure
  // When the MCP registry admits bundled plugin commands
  const registry = await Effect.runPromise(bundledMcpRegistry().pipe(Effect.provide(RedactionService.layer)));
  // Then the never-allowed id is absent and nothing reports a conflict the owner never requested
  expect(knownIdsOf(registry).has("db:creds:apply")).toBe(false);
  expect(registry.diagnostics).not.toContainEqual(
    expect.objectContaining({
      _tag: "McpAllowlistConflictError",
      message: expect.stringContaining("db:creds:apply"),
    }),
  );
});

test("--allow rejects app:remote:tether even when the id is otherwise known", async () => {
  // Given an allow list naming tether and a registry that knows the id
  // When the allow ids are validated
  const result = await Effect.runPromise(
    Effect.result(validateMcpAllowlistIds({ allow: [tether], deny: [], tooling: false }, new Set([tether]))),
  );
  // Then validation fails before the session starts
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "McpToolInputError", toolId: tether } });
});

test("dispatch refuses app:remote:tether even when registered and allowed", async () => {
  // Given a registry and effective allowlist that both contain tether
  let executed = 0;
  const entry: McpCommandEntry = {
    kind: "command" as const,
    spec: {
      id: tether,
      summary: "Tether fixture",
      resultSchema: Schema.String,
      run: () => Effect.succeed("ran"),
    },
  };
  // When a client calls the tool
  const exit = await Effect.runPromise(
    Effect.exit(
      dispatchTool(
        { toolId: tether },
        {
          registry: new Map([[tether, entry]]),
          effective: new Set([tether]),
          allowlistSource: "allow",
          redactor: createRedactor("secrets", { values: [] }),
          resultRedactor: () => Effect.succeed(createRedactor("secrets", { values: [] })),
          execute: () =>
            Effect.sync(() => {
              executed++;
              return { _tag: "success" as const, value: "ran" };
            }),
        },
      ),
    ),
  );
  // Then the call is rejected without executing
  expect(exit).toMatchObject({ _tag: "Failure" });
  expect(JSON.stringify(exit)).toContain("McpToolNotAllowedError");
  expect(executed).toBe(0);
});

test("an external self-allowed destructive command is reported from its manifest without loading", async () => {
  // Given a destructive external command that sets mcpAllowed and a loader that must not run
  const graph = pluginFixtureGraph(spec, { destructive: true });
  let loads = 0;
  const commands = graph.commands.map((command) => ({
    ...command,
    load: async () => {
      loads++;
      return spec;
    },
  }));
  // When a session that never allowed it projects its plugins
  const registry = await Effect.runPromise(
    mcpRegistryWithPlugins({ commandEntries: [] }, allowing()).pipe(
      Effect.provideService(PluginContributionGraph, { ...graph, commands }),
      Effect.provide(RedactionService.layer),
    ),
  );
  // Then the conflict comes from the descriptor alone
  expect(registry.diagnostics).toContainEqual(expect.objectContaining({ _tag: "McpAllowlistConflictError" }));
  expect(registry.commandEntries).toEqual([]);
  expect(loads).toBe(0);
});
