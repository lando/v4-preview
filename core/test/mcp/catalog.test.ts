import { describe, expect, test } from "bun:test";
import { normalizeToolingInput } from "@lando/landofile/tooling-input-normalize";
import { buildCatalog, computeEffectiveAllowlist } from "@lando/mcp/catalog";
import { type McpDispatchDeps, dispatchTool } from "@lando/mcp/dispatch";
import {
  type McpCommandEntry,
  type McpCommandSpec,
  appPathInputSchema,
  deriveToolInputSchema,
  validateToolInput,
} from "@lando/mcp/registry";
import { McpToolInputError } from "@lando/sdk/errors";
import { AbsolutePath, ToolingInputRevision } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { type ScratchAcquireInput, ScratchAppService } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { appConfigDescribeSpec } from "../../src/cli/command-specs/app-config.ts";
import { infoSpec, rebuildSpec } from "../../src/cli/command-specs/app-lifecycle.ts";
import { listSpec as typedListSpec } from "../../src/cli/command-specs/apps.ts";
import { metaConfigSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { mcpRegistryFromBuiltIns, mcpRegistryWithToolingEntries } from "../../src/cli/commands/meta/mcp.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { defaultIdsOf } from "../../src/cli/commands/meta/mcp-registry.ts";
import { scratchStart, scratchStartOptionsFromInput } from "../../src/cli/commands/scratch.ts";
import { EmptyResultSchema, type LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { Flags } from "../../src/cli/spec/metadata.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

const listSpec: LandoCommandSpec = typedListSpec;

const spec = (id: string, extra: Partial<LandoCommandSpec> = {}): LandoCommandSpec => ({
  id,
  summary: `${id} summary`,
  namespace: id.split(":")[0] as LandoCommandSpec["namespace"],
  bootstrap: "app",
  resultSchema: EmptyResultSchema,
  run: () => Schema.encodeSync(EmptyResultSchema) as never,
  ...extra,
});

const entry = (
  id: string,
  extra: Partial<LandoCommandSpec> = {},
): Extract<McpCommandEntry, { readonly kind: "command" }> => ({
  kind: "command" as const,
  spec: spec(id, extra),
});

describe("deriveToolInputSchema", () => {
  test("projects built-in positional choices into an enum", () => {
    const spec: LandoCommandSpec = metaConfigSpec;
    expect(deriveToolInputSchema(spec)).toMatchObject({
      properties: {
        args: {
          properties: {
            subcommand: {
              type: "string",
              enum: ["view", "get", "set", "unset", "edit", "validate", "describe", "telemetry", "translate"],
            },
          },
        },
      },
    });
  });
  test("config describe accepts an optional key and runs without app context", async () => {
    const spec: LandoCommandSpec = appConfigDescribeSpec;
    const input = validateToolInput(spec, {});
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries: [{ kind: "command" as const, spec }],
      effective: computeEffectiveAllowlist({ defaults: ["app:config:describe"] }),
    });
    expect(catalog.tools[0]).toMatchObject({
      commandId: "app:config:describe",
      destructive: false,
      inputSchema: { properties: { args: { properties: { key: { type: "string" } } } } },
    });
    expect(await Effect.runPromise(appConfigDescribeSpec.run(input))).toMatchObject({
      subcommand: "describe",
      key: "",
      keys: expect.arrayContaining([expect.objectContaining({ key: "services" })]),
    });
  });
  test("projects repeatable service arrays for app info and rebuild", () => {
    // Given
    const specs: ReadonlyArray<LandoCommandSpec> = [infoSpec, rebuildSpec];

    // When
    const schemas = specs.map(deriveToolInputSchema);

    // Then
    for (const schema of schemas) {
      expect(schema).toMatchObject({
        properties: {
          flags: {
            properties: {
              service: { type: "array", items: { type: "string" } },
            },
          },
        },
      });
    }
  });

  test("projects flags and args into a closed object schema", () => {
    const schema = deriveToolInputSchema(
      spec("app:info", {
        flags: { format: { type: "string", required: true, description: "Output format." } },
        args: { name: { type: "string" } },
      }),
    );
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        flags: {
          type: "object",
          additionalProperties: false,
          properties: { format: { type: "string", description: "Output format." } },
          required: ["format"],
        },
        args: {
          type: "object",
          properties: { name: { type: "string" } },
        },
        appPath: { type: "string", description: expect.stringContaining("App directory") },
      },
    });
  });

  test("projects enum values for apps:list --status inside items", () => {
    expect(deriveToolInputSchema(listSpec)).toMatchObject({
      properties: {
        flags: {
          properties: {
            status: {
              type: "array",
              items: { type: "string", enum: ["active", "stopped", "unknown"] },
            },
          },
        },
      },
    });
  });

  test("apps:list over MCP leaves out the flag that drops cached entries", () => {
    const [listed] = mcpRegistryFromBuiltIns([{ spec: listSpec }]).commandEntries;
    if (listed === undefined) throw new Error("apps:list is not projected");
    expect(listSpec.flags).toHaveProperty("prune");
    expect(() => validateToolInput(listed.spec, { flags: { prune: true } })).toThrow(McpToolInputError);
    expect(validateToolInput(listed.spec, { flags: { status: ["active"] } })).toBeDefined();
  });

  test("projects a record flag with prompt-answer values", () => {
    const recordSpec: McpCommandSpec = {
      id: "apps:create",
      summary: "Create",
      flags: { answers: { type: "record", description: "Typed answers by address." } },
      resultSchema: EmptyResultSchema,
      run: () => Effect.succeed({}),
    };
    const schema = deriveToolInputSchema(recordSpec);
    expect(schema).toMatchObject({
      properties: {
        flags: {
          properties: {
            answers: {
              type: "object",
              description: "Typed answers by address.",
              additionalProperties: {
                anyOf: [
                  { type: "string" },
                  { type: "number" },
                  { type: "boolean" },
                  {
                    type: "array",
                    items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] },
                  },
                ],
              },
            },
          },
        },
      },
    });
    expect(
      validateToolInput(recordSpec, {
        flags: { answers: { title: "Welcome", count: 2, confirmed: true, tags: ["a", 2] } },
      }).flags,
    ).toEqual({ answers: { title: "Welcome", count: 2, confirmed: true, tags: ["a", 2] } });
  });

  test("rejects a record with nested objects or non-finite values at the value path", () => {
    const recordSpec: McpCommandSpec = {
      id: "apps:create",
      summary: "Create",
      flags: { answers: { type: "record" } },
      resultSchema: EmptyResultSchema,
      run: () => Effect.succeed({}),
    };
    for (const [answers, path] of [
      [{ nested: {} }, "flags.answers.nested"],
      [{ list: [null] }, "flags.answers.list"],
      [{ count: Number.POSITIVE_INFINITY }, "flags.answers.count"],
      [[], "flags.answers"],
    ] as const) {
      try {
        validateToolInput(recordSpec, { flags: { answers } });
        throw new Error(`Expected rejection at ${path}`);
      } catch (error) {
        expect(error).toBeInstanceOf(McpToolInputError);
        expect((error as McpToolInputError).path).toBe(path);
      }
    }
  });

  test("a command with no flags/args gets empty closed groups", () => {
    const schema = deriveToolInputSchema(spec("meta:version"));
    expect(schema).toMatchObject({
      properties: {
        flags: { type: "object", properties: {}, additionalProperties: false },
        args: { type: "object", properties: {}, additionalProperties: false },
      },
    });
    expect((schema.properties as Record<string, { required?: string[] }>).flags?.required).toBeUndefined();
  });
});

describe("validateToolInput", () => {
  const withFlags = spec("app:logs", {
    flags: { format: { type: "string", required: true }, tail: Flags.integer() },
    args: { service: { type: "string" } },
  });

  const withMultipleFlag = spec("app:logs", {
    flags: { service: { type: "string", multiple: true } },
  });

  test("rejects a missing required flag with the flag path", () => {
    try {
      validateToolInput(withFlags, { flags: {} });
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolInputError);
      expect((error as McpToolInputError).path).toBe("flags.format");
    }
  });

  test("rejects an unknown flag with its path", () => {
    try {
      validateToolInput(withFlags, { flags: { format: "json", nope: true } });
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect((error as McpToolInputError).path).toBe("flags.nope");
    }
  });

  test("rejects a wrong-typed arg with its path", () => {
    try {
      validateToolInput(withFlags, { flags: { format: "json" }, args: { service: 12 } });
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect((error as McpToolInputError).path).toBe("args.service");
    }
  });

  test("rejects wrong-typed multiple flag items with the flag path", () => {
    try {
      validateToolInput(withMultipleFlag, { flags: { service: ["appserver", 12] } });
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolInputError);
      expect((error as McpToolInputError).path).toBe("flags.service");
    }
  });

  test("accepts a valid input and returns normalized flags/args", () => {
    expect(
      validateToolInput(withFlags, { flags: { format: "json", tail: 10 }, appPath: "/tmp/app" }),
    ).toEqual({
      flags: { format: "json", tail: 10 },
      args: {},
    });
  });

  test("rejects unknown apps:list --status values with the flag path", () => {
    try {
      validateToolInput(listSpec, { flags: { status: ["running"] } });
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolInputError);
      expect((error as McpToolInputError).path).toBe("flags.status");
      expect((error as McpToolInputError).message).toContain("active, stopped, unknown");
    }
  });

  test("rejects unknown top-level input properties", () => {
    const input = { flags: { format: "json" }, cwd: "/tmp/app" };
    try {
      validateToolInput(withFlags, input);
      throw new Error("expected McpToolInputError");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolInputError);
      expect((error as McpToolInputError).path).toBe("cwd");
    }
  });
});

describe("computeEffectiveAllowlist", () => {
  test("unions defaults with allow", () => {
    const result = computeEffectiveAllowlist({ defaults: ["app:info"], allow: ["app:destroy"] });
    expect([...result.ids].sort()).toEqual(["app:destroy", "app:info"]);
    expect(result.source).toContain("allow");
  });

  test("deny wins over allow and defaults", () => {
    const result = computeEffectiveAllowlist({
      defaults: ["app:info", "app:logs"],
      allow: ["app:exec"],
      deny: ["app:exec", "app:logs"],
    });
    expect([...result.ids]).toEqual(["app:info"]);
    expect(result.source).toContain("deny");
  });
});

describe("buildCatalog", () => {
  test("exposes declared tooling flag and arg names in the derived input schema", () => {
    // Given
    const projected = mcpRegistryWithToolingEntries({ commandEntries: [] }, [
      {
        id: "app:greet",
        summary: "Greet",
        _tag: "Ready",
        sourceKind: "tooling",
        visibility: "public",
        input: {
          flags: [{ name: "loud", boolean: true, required: false, sensitive: false }],
          args: [{ name: "target", order: 0, required: true, sensitive: false }],
          acceptsArguments: true,
          revision: ToolingInputRevision.make("fixture-revision"),
        },
      },
    ]);
    // When
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...projected,
      effective: computeEffectiveAllowlist({ defaults: [], allow: ["app:greet"] }),
      options: { tooling: true },
    });
    // Then
    expect(catalog.tools[0]?.inputSchema).toEqual({
      type: "object",
      required: ["args"],
      "x-lando-input-revision": "fixture-revision",
      "x-lando-accepts-arguments": true,
      additionalProperties: false,
      properties: {
        flags: { type: "object", additionalProperties: false, properties: { loud: { type: "boolean" } } },
        args: {
          type: "object",
          additionalProperties: false,
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        appPath: appPathInputSchema(),
      },
    });
  });

  const commandEntries = [entry("app:info"), entry("app:logs"), entry("meta:version")];

  test("emits one sorted tool per effective-allowlist command", () => {
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries,
      effective: computeEffectiveAllowlist({ defaults: ["meta:version", "app:info"] }),
    });
    expect(catalog.tools.map((tool) => tool.toolId)).toEqual(["app:info", "meta:version"]);
    expect(catalog.tools[0]).toMatchObject({
      toolId: "app:info",
      commandId: "app:info",
      title: "app:info summary",
      destructive: false,
    });
  });

  test("marks an explicitly-allowed destructive id as destructive", () => {
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries: [entry("app:destroy", { destructive: "always" })],
      effective: computeEffectiveAllowlist({ defaults: [], allow: ["app:destroy"] }),
    });
    expect(catalog.tools[0]).toMatchObject({ toolId: "app:destroy", destructive: true });
  });

  test("tells agents what a tooling tool runs in its description", () => {
    const projected = mcpRegistryWithToolingEntries({ commandEntries: [] }, [
      {
        id: "app:composer",
        summary: "Run composer",
        _tag: "Ready",
        sourceKind: "tooling",
        visibility: "public",
        input: Result.getOrThrow(normalizeToolingInput("composer", {})),
        runs: {
          kind: "commands",
          steps: 1,
          targets: [{ kind: "service", name: "appserver" }],
          program: "composer",
        },
      },
      {
        id: "app:deploy",
        summary: "",
        _tag: "Ready",
        sourceKind: "bun-script",
        visibility: "public",
        input: Result.getOrThrow(normalizeToolingInput("deploy", {})),
        runs: { kind: "script", path: ".lando/scripts/deploy.bun.sh" },
      },
      {
        id: "app:plain",
        summary: "Plain",
        _tag: "Ready",
        sourceKind: "tooling",
        visibility: "public",
        input: Result.getOrThrow(normalizeToolingInput("plain", {})),
      },
    ]);
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...projected,
      effective: computeEffectiveAllowlist({
        defaults: [],
        allow: ["app:composer", "app:deploy", "app:plain"],
      }),
      options: { tooling: true },
    });
    expect(
      Object.fromEntries(catalog.tools.map((tool) => [tool.toolId, [tool.title, tool.description]])),
    ).toEqual({
      "app:composer": ["Run composer", "Run composer Runs `composer` in appserver."],
      "app:deploy": ["", "Runs .lando/scripts/deploy.bun.sh on the host."],
      "app:plain": ["Plain", "Plain"],
    });
  });

  test("projects tooling entries only when tooling is requested", () => {
    const base = {
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries,
      toolingEntries: [{ ...entry("app:php"), kind: "tooling" as const }],
      effective: computeEffectiveAllowlist({ defaults: ["app:info"], allow: ["app:php"] }),
    };
    expect(buildCatalog(base).tools.map((t) => t.toolId)).toEqual(["app:info"]);
    expect(buildCatalog({ ...base, options: { tooling: true } }).tools.map((t) => t.toolId)).toEqual([
      "app:info",
      "app:php",
    ]);
  });

  test("filters tooling entries through the effective allowlist", () => {
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries,
      toolingEntries: [{ ...entry("app:php"), kind: "tooling" as const }],
      effective: computeEffectiveAllowlist({ defaults: ["app:info"], allow: ["app:php"], deny: ["app:php"] }),
      options: { tooling: true },
    });
    expect(catalog.tools.map((t) => t.toolId)).toEqual(["app:info"]);
  });

  test("emits constrained app config projections instead of the umbrella", () => {
    const projected = mcpRegistryFromBuiltIns([{ spec: spec("app:config", { summary: "App config" }) }]);

    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      commandEntries: projected.commandEntries,
      effective: computeEffectiveAllowlist({ defaults: ["app:config:get", "app:config:view"] }),
    });

    expect(catalog.tools.map((tool) => tool.toolId)).toEqual(["app:config:get", "app:config:view"]);
    expect(catalog.tools.find((tool) => tool.toolId === "app:config:get")?.inputSchema).toMatchObject({
      properties: {
        args: { properties: { key: { type: "string" } } },
        flags: { properties: { source: { enum: ["raw", "merged", "resolved"] }, path: { type: "string" } } },
      },
    });
    expect(catalog.tools.find((tool) => tool.toolId === "app:config:view")?.inputSchema).toMatchObject({
      properties: {
        args: { properties: {} },
        flags: { properties: { source: { enum: ["raw", "merged", "resolved"] }, path: { type: "string" } } },
      },
    });
    expect(catalog.tools.find((tool) => tool.toolId === "app:config:get")?.inputSchema).not.toHaveProperty(
      "properties.args.required",
    );
    for (const tool of catalog.tools) {
      expect(tool.inputSchema).not.toHaveProperty("properties.flags.required");
      expect(tool.inputSchema).toHaveProperty("properties.flags.properties.source.type", "string");
    }
  });
});

describe("scratch MCP tools", () => {
  const registry = mcpRegistryFromBuiltIns(
    loadedBuiltIns.filter(({ spec }) => spec.id.startsWith("apps:scratch:")),
  );
  const startId = "apps:scratch:start";
  const runId = "apps:scratch:run";
  const defaults = defaultIdsOf(registry);
  const optedIn = computeEffectiveAllowlist({ defaults, allow: [startId] });

  test("list remains public by default; start and run require opt-in", () => {
    const catalog = (allow: readonly string[] = []) =>
      buildCatalog({
        builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
        ...registry,
        effective: computeEffectiveAllowlist({ defaults, allow }),
      }).tools.map((tool) => tool.toolId);
    expect(catalog()).toEqual(["apps:scratch:list"]);
    expect(catalog([startId])).toEqual(["apps:scratch:list", startId]);
    expect(catalog([runId])).toEqual(["apps:scratch:list", runId]);
  });

  test("opted-in start publishes canonical modes and a nonempty target", () => {
    const catalog = buildCatalog({
      builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
      ...registry,
      effective: optedIn,
    });
    expect(catalog.tools.find((tool) => tool.toolId === startId)?.inputSchema).toMatchObject({
      properties: {
        flags: {
          properties: {
            isolate: { enum: ["full", "baked", "cwd"] },
            "mount-cwd": { type: "string", minLength: 1 },
          },
        },
      },
    });
  });

  const redactor = createRedactor("secrets");
  const deps = {
    registry: new Map(registry.commandEntries.map((entry) => [entry.spec.id, entry])),
    effective: optedIn.ids,
    allowlistSource: optedIn.source,
    redactor,
    resultRedactor: () => Effect.succeed(redactor),
  } satisfies McpDispatchDeps;

  test.each([
    { flags: { fork: true, detach: true, "mount-cwd": "" }, path: "flags.mount-cwd" },
    { flags: { fork: true, detach: true, isolate: "none" }, path: "flags.isolate" },
  ])("rejects invalid start input at $path before using the runtime", async ({ flags, path }) => {
    const result = await Effect.runPromise(
      dispatchTool(
        { toolId: startId, input: { flags } },
        { ...deps, execute: () => Effect.die(new Error("Invalid input reached the runtime")) },
      ).pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "McpToolInputError", path } });
  });

  test("named mount target reaches detached acquire without CLI argv", async () => {
    const root = AbsolutePath.make("/tmp/scratch-named");
    const handle = { id: "scratch-named", app: { kind: "scratch", id: "scratch-named", root } } as const;
    const acquired: ScratchAcquireInput[] = [];
    const unexpected = Effect.die(new Error("Expected only detached acquisition"));
    const scratch = ScratchAppService.of({
      kind: "scratch",
      root: unexpected,
      ensureRoot: unexpected,
      synthesizeId: () => unexpected,
      paths: () => unexpected,
      acquire: (input) =>
        Effect.sync(() => {
          acquired.push(input);
          return handle;
        }),
      resolveById: () => unexpected,
      info: () => unexpected,
      list: () => unexpected,
      start: () => unexpected,
      stop: () => unexpected,
      destroy: () => unexpected,
      gc: () => unexpected,
    });
    const result = await Effect.runPromise(
      dispatchTool(
        { toolId: startId, input: { flags: { fork: true, detach: true, "mount-cwd": "/srv/work" } } },
        {
          ...deps,
          execute: (_, input) => {
            expect(input.argv).toEqual([]);
            return scratchStart(scratchStartOptionsFromInput(input)).pipe(
              Effect.provideService(ScratchAppService, scratch),
              Effect.map((value) => ({ _tag: "success", value }) as const),
              Effect.orDie,
            );
          },
        },
      ),
    );
    expect(result.envelope).toMatchObject({ ok: true, result: { handle, detached: true } });
    expect(acquired).toEqual([expect.objectContaining({ detached: true, cwdMountTarget: "/srv/work" })]);
  });
});
