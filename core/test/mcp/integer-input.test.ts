import { expect, test } from "bun:test";
import { deriveToolInputSchema, validateToolInput } from "@lando/mcp/registry";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import { McpToolInputError } from "@lando/sdk/errors";
import { Effect, Layer, Result, Schema } from "effect";
import { logsSpec as typedLogsSpec } from "../../src/cli/command-specs/app/logs";
import { openSpec as typedOpenSpec } from "../../src/cli/command-specs/app/open";
import { metaSourcesGcSpec } from "../../src/cli/command-specs/meta/sources/gc";
import { splitCommandTokens } from "../../src/cli/command-tokens";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../src/cli/commands/meta/mcp-registry";
import { parseFlagValue } from "../../src/cli/compiled-argv";
import { validateEventCommandInput } from "../../src/cli/event-command-input";
import { specOwnerPolicy } from "../../src/cli/flag-claims";
import { validateCliFlagValues } from "../../src/cli/flag-value-validation";
import {
  pluginFlagDefinitions,
  pluginOwnedCliFlagError,
  pluginOwnedCommandInputFromArgv,
} from "../../src/cli/run-plugin-owned-command";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec";
import { Flags } from "../../src/cli/spec/metadata";
import { serviceLayer } from "../../src/mcp-command-executor";

const logsSpec: LandoCommandSpec = typedLogsSpec;
const openSpec: LandoCommandSpec = typedOpenSpec;
const sourcesGcSpec: LandoCommandSpec = metaSourcesGcSpec;

test("advertises hostname selection as a string argument and not a route flag", () => {
  const schema = deriveToolInputSchema(openSpec);
  expect(schema).toMatchObject({
    properties: { args: { properties: { hostname: { type: "string" } } } },
  });
  expect(schema).not.toHaveProperty("properties.flags.properties.route");
});

test("projects logs tail as an integer", () => {
  expect(deriveToolInputSchema(logsSpec)).toMatchObject({
    properties: { flags: { properties: { tail: { type: "integer" } } } },
  });
});
test("accepts JSON integer tail through the shared validator", () => {
  expect(validateToolInput(logsSpec, { flags: { tail: 7 } }).flags.tail).toBe(7);
});
test("projects and enforces an integer flag minimum for MCP callers", () => {
  expect(deriveToolInputSchema(sourcesGcSpec)).toMatchObject({
    properties: { flags: { properties: { "older-than": { type: "integer", minimum: 0 } } } },
  });
  expect(validateToolInput(sourcesGcSpec, { flags: { "older-than": 0 } }).flags["older-than"]).toBe(0);
  expect(() => validateToolInput(sourcesGcSpec, { flags: { "older-than": -1 } })).toThrow(McpToolInputError);
});
test("uses integer metadata rather than the flag name on native inputs", () => {
  const flags = { count: Flags.integer(), tail: Flags.string() };
  expect(parseFlagValue(flags.count, "7")).toBe(7);
  expect(parseFlagValue(flags.tail, "seven")).toBe("seven");
  expect(validateCliFlagValues(["--tail=seven"], flags)).toBeUndefined();
  expect(validateCliFlagValues(["--count=7.5"], flags)).toMatchObject({
    _tag: "MalformedCliFlagValueError",
    flag: "count",
    issue: "invalid_integer",
  });
});
test("keeps plugin-owned integer flags on the native validation and parsing path", () => {
  const spec = { id: "db:inspect", flags: { count: Flags.integer() } };
  const tokens = (argv: ReadonlyArray<string>) =>
    splitCommandTokens(argv, specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;
  expect(pluginOwnedCliFlagError(spec, tokens(["--count=7.5"]))).toMatchObject({
    _tag: "MalformedCliFlagValueError",
    flag: "count",
    issue: "invalid_integer",
  });
  expect(pluginOwnedCommandInputFromArgv(spec, tokens(["--count=7.5"])).flags.count).toBeUndefined();
  expect(pluginOwnedCommandInputFromArgv(spec, tokens(["--count=7"])).flags.count).toBe(7);
});
test("preserves native and structured input error tags for invalid tail", async () => {
  const event = await Effect.runPromise(
    Effect.result(validateEventCommandInput(logsSpec, { flags: { tail: 1.5 }, args: {}, raw: [] })),
  );
  expect(validateCliFlagValues(["--tail=1.5"], logsSpec.flags ?? {})).toMatchObject({
    _tag: "MalformedCliFlagValueError",
    flag: "tail",
  });
  expect(Result.isFailure(event) ? event.failure : undefined).toMatchObject({
    _tag: "CommandInputValidationError",
    field: "tail",
  });
});
test.each([1.5, "7", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  "rejects invalid tail %s with its own input tag and path",
  (tail) => {
    expect(() => validateToolInput(logsSpec, { flags: { tail } })).toThrow(
      expect.objectContaining({ _tag: "McpToolInputError", path: "flags.tail" }),
    );
  },
);
test.each([7, 1.5, "7"])("validates real logsSpec tail %s through JSON-RPC transport", async (tail) => {
  const executed: unknown[] = [];
  const spec = {
    ...logsSpec,
    run: (input: { readonly flags: Record<string, unknown> }) =>
      Effect.sync(() => {
        executed.push(input.flags.tail);
        return { app: "demo", lines: [] };
      }),
  };
  const layer = serviceLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          McpRuntimeConfig,
          McpRuntimeConfig.of({
            builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
            cwd: process.cwd(),
            env: { ...process.env },
            commandEntries: [{ kind: "command" as const, spec }],
            defaultAllowlist: [logsSpec.id],
            apps: testAppGenerations(),
          }),
        ),
        RedactionService.layer,
      ),
    ),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }));
        return yield* client.request("tools/call", { name: logsSpec.id, arguments: { flags: { tail } } });
      }),
    ).pipe(Effect.provide(layer)),
  );
  if (tail === 7) {
    expect(executed).toEqual([tail]);
    expect(response).toMatchObject({ result: { isError: false, structuredContent: { ok: true } } });
  } else {
    expect(executed).toEqual([]);
    const result = Schema.decodeUnknownSync(
      Schema.Struct({
        isError: Schema.Literal(true),
        content: Schema.Array(Schema.Struct({ text: Schema.String })),
      }),
    )(response.result);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject({
      ok: false,
      error: { _tag: "McpToolInputError", path: "flags.tail", toolId: logsSpec.id },
    });
    expect(Schema.decodeUnknownSync(Schema.JsonObject)(response.result).structuredContent).toEqual(
      JSON.parse(result.content[0]?.text ?? "null"),
    );
  }
});
