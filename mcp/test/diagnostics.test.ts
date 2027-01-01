import { expect, test } from "bun:test";
import type { McpAppGeneration, McpGenerationCommand } from "@lando/mcp/apps";
import { makeMcpAllowPolicy } from "@lando/mcp/catalog";
import {
  type McpDiagnostic,
  McpDiagnostics,
  McpService,
  boundDiagnostics,
  pluginDiagnostics,
} from "@lando/mcp/service";
import { startStdioClient } from "@lando/mcp/testing";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { REDACTED } from "@lando/sdk/secrets";
import { Context, Effect, Fiber, Schema } from "effect";
import { serverLayer } from "./server";

const failed = (id: string, source: "bundled" | "external", mcpAllowed = true) =>
  ({
    _tag: "Failed",
    commandId: id,
    error: new SyntaxError("invalid module"),
    owner: { kind: "command" as const, spec: { id, mcpAllowed }, plugin: { name: `owner-${id}`, source } },
    diagnostic: {
      _tag: "PluginLoadError",
      message: `Cannot load ${id}`,
      remediation: "Repair the module and retry.",
    },
  }) satisfies McpGenerationCommand;

test.each([
  { source: "bundled" as const, reviewed: true, allow: [], deny: [], visible: true },
  { source: "bundled" as const, reviewed: false, allow: [], deny: [], visible: false },
  { source: "external" as const, reviewed: true, allow: [], deny: [], visible: false },
  { source: "external" as const, reviewed: false, allow: ["db:snapshots"], deny: [], visible: true },
  {
    source: "bundled" as const,
    reviewed: true,
    allow: ["db:snapshots"],
    deny: ["db:snapshots"],
    visible: false,
  },
])(
  "failed $source owner disclosure requires reviewed defaults or explicit authorization %#",
  ({ source, reviewed, allow, deny, visible }) => {
    const generation: McpAppGeneration = {
      key: "/app",
      context: Context.makeUnsafe<unknown>(new Map()),
      commands: new Map([["db:snapshots", failed("db:snapshots", source, reviewed)]]),
    };
    const diagnostics = pluginDiagnostics(
      generation,
      makeMcpAllowPolicy({ defaults: ["db:snapshots"], allow, deny }),
    );
    expect(diagnostics.map((record) => record.commandId)).toEqual(visible ? ["db:snapshots"] : []);
  },
);

test("omission accounting excludes denied, hidden, unowned, and never-allowed failures", () => {
  const hidden = failed("fixture:hidden", "bundled");
  const commands = new Map<string, McpGenerationCommand>([
    ["fixture:denied", failed("fixture:denied", "external")],
    ["app:remote:tether", failed("app:remote:tether", "bundled")],
    [
      "fixture:hidden",
      { ...hidden, owner: { ...hidden.owner, spec: { ...hidden.owner.spec, hidden: true } } },
    ],
    ["fixture:unowned", { _tag: "Failed", commandId: "fixture:unowned", error: new SyntaxError("private") }],
  ]);
  const policy = makeMcpAllowPolicy({
    defaults: [...commands.keys()],
    allow: [...commands.keys()],
    deny: ["fixture:denied"],
  });
  const result = boundDiagnostics(
    7,
    pluginDiagnostics({ key: "/app", context: Context.makeUnsafe<unknown>(new Map()), commands }, policy),
    createStandaloneRedactor("secrets"),
  );
  expect(result).toEqual({ revision: 7, diagnostics: [], omittedDiagnosticCount: 0 });
});

test("diagnostics redact before the total UTF-8 bound and omit whole locations with accurate accounting", () => {
  const secret = "sensitive-value-".repeat(2000);
  const redactor = createStandaloneRedactor("secrets", { authoritativeTokens: [secret] });
  const records: readonly McpDiagnostic[] = [
    { commandId: "app:redacted", kind: "tooling", _tag: "ToolingCompileError", message: secret },
    {
      commandId: "app:oversized",
      kind: "tooling",
      _tag: "ToolingCompileError",
      message: "Invalid input",
      issues: [
        {
          path: ["tooling", "oversized", "\u754c".repeat(6000)],
          message: "Invalid location",
          reason: "invalid-declaration",
        },
      ],
    },
    { commandId: "app:small", kind: "tooling", _tag: "ToolingCompileError", message: "Invalid flag" },
  ];
  const result = boundDiagnostics(3, records, redactor);
  expect(result).toEqual({
    revision: 3,
    diagnostics: [
      {
        commandId: "app:redacted",
        kind: "tooling",
        _tag: "ToolingCompileError",
        message: "[redacted]",
        remediation: "Correct the tooling task definition and retry the command.",
        issues: [],
        omittedIssueCount: 0,
      },
      {
        commandId: "app:oversized",
        kind: "tooling",
        _tag: "ToolingCompileError",
        message: "Invalid input",
        remediation: "Correct the tooling task definition and retry the command.",
        issues: [],
        omittedIssueCount: 1,
      },
      {
        commandId: "app:small",
        kind: "tooling",
        _tag: "ToolingCompileError",
        message: "Invalid flag",
        remediation: "Correct the tooling task definition and retry the command.",
        issues: [],
        omittedIssueCount: 0,
      },
    ],
    omittedDiagnosticCount: 0,
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16 * 1024);
  expect(JSON.stringify(result)).not.toContain(secret);
});

test("a redaction token that matches a schema literal does not fail the read", () => {
  const records: readonly McpDiagnostic[] = [
    {
      commandId: "app:deploy",
      kind: "tooling",
      _tag: "ToolingCompileError",
      message: "Invalid tooling flag",
    },
    { commandId: "fixture:load", kind: "plugin", _tag: "PluginLoadError", message: "tooling plugin failed" },
  ];
  const result = boundDiagnostics(
    1,
    records,
    createStandaloneRedactor("secrets", { authoritativeTokens: ["tooling"] }),
  );
  expect(result.omittedDiagnosticCount).toBe(0);
  expect(result.diagnostics.map((record) => [record.commandId, record.kind, record.message])).toEqual([
    ["app:deploy", "tooling", "Invalid [redacted] flag"],
    ["fixture:load", "plugin", "[redacted] plugin failed"],
  ]);
});

test("a tooling diagnostic that fills its own budget still publishes inside the document bound", () => {
  // 1,933-byte messages keep all eight issues in a ~16,305-byte projection, inside the wrapper overhead.
  const issues = Array.from({ length: 8 }, (_, index) => ({
    path: ["tooling", "packed", "flags", `f${index}`],
    message: "x".repeat(1933),
    reason: "alias-collision",
  }));
  const result = boundDiagnostics(
    7,
    [{ commandId: "app:packed", kind: "tooling", _tag: "ToolingCompileError", message: "Packed", issues }],
    createStandaloneRedactor("secrets"),
  );
  const [record] = result.diagnostics;
  expect(result.omittedDiagnosticCount).toBe(0);
  expect(record?.message).toBe("Packed");
  expect(record?.remediation).toBe("Correct the tooling task definition and retry the command.");
  expect((record?.issues ?? []).length + (record?.omittedIssueCount ?? 0)).toBe(8);
  expect(record?.omittedIssueCount).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16 * 1024);
});

test("removing a tooling task does not grant its implicit allowance to a selected external plugin", async () => {
  const spec = {
    id: "fixture:replaced",
    summary: "Current owner",
    resultSchema: Schema.String,
    run: () => Effect.succeed("tooling"),
  };
  let removed = false;
  const generation: McpAppGeneration = {
    key: process.cwd(),
    context: Context.makeUnsafe<unknown>(new Map()),
    commands: new Map([
      [
        spec.id,
        {
          _tag: "Eligible",
          entry: {
            kind: "command" as const,
            spec: { ...spec, run: () => Effect.succeed("external") },
            plugin: { name: "replacement", source: "external" },
          },
        },
      ],
    ]),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio", tooling: true }));
        const before = yield* client.request("tools/list");
        expect(before.result).toMatchObject({ tools: [expect.objectContaining({ name: spec.id })] });
        removed = true;
        expect((yield* client.request("tools/list")).result).toMatchObject({ tools: [] });
        expect(yield* client.request("tools/call", { name: spec.id, arguments: {} })).toHaveProperty("error");
        yield* client.close;
        yield* Fiber.join(client.fiber);
      }).pipe(
        Effect.provide(
          serverLayer({
            toolingEntries: [{ kind: "tooling" as const, spec }],
            apps: Effect.succeed({ acquire: () => Effect.succeed(generation) }),
            toolingCatalog: () =>
              Effect.succeed({
                revision: removed ? "removed" : "present",
                entries: removed ? [] : [{ kind: "tooling" as const, spec }],
                unavailable: [],
                claims: [],
              }),
          }),
        ),
      ),
    ),
  );
});

test("a token matching a diagnostics literal survives resource serialization and still decodes", async () => {
  const records: readonly McpDiagnostic[] = [
    {
      commandId: "app:deploy",
      kind: "tooling",
      _tag: "ToolingCompileError",
      message: "Invalid tooling flag",
    },
  ];
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio", tooling: true }));
        return yield* client.request("resources/read", { uri: "lando://diagnostics" });
      }).pipe(Effect.provide(serverLayer({ toolingUnavailable: records }, ["tooling"]))),
    ),
  );
  const resource = Schema.decodeUnknownSync(
    Schema.Struct({ contents: Schema.Array(Schema.Struct({ text: Schema.String })) }),
  )(response.result);
  const payload = Schema.decodeUnknownSync(McpDiagnostics)(JSON.parse(resource.contents[0]?.text ?? "null"));
  expect(payload.diagnostics[0]).toMatchObject({ kind: "tooling", commandId: "app:deploy" });
  expect(payload.diagnostics[0]?.message).toBe(`Invalid ${REDACTED} flag`);
});
