import { expect } from "bun:test";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeList = Schema.decodeUnknownSync(
  Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.JsonObject })),
  }),
);
const decodeCall = Schema.decodeUnknownSync(
  Schema.Struct({ isError: Schema.Boolean, structuredContent: Schema.JsonObject }),
);
const toolName = "meta:templates:list";
const validateTool = "meta:templates:validate";

export const cases: readonly GuideCase[] = [
  {
    id: "list-bundled-templates",
    reason: "Check the default MCP template catalog against the CLI without an app or a provider.",
    tags: ["mcp", "templates"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const cli = yield* context.runCli("lando templates --format=json");
        expect(cli.exitCode, cli.stderr).toBe(0);
        const expected = decodeFrame(cli.stdout).result;
        expect(expected).toEqual({
          templates: expect.arrayContaining([
            { id: "drupal-module", title: expect.any(String), target: "either" },
          ]),
        });

        const child = yield* context.startCli("lando mcp", { stdin: "pipe" });
        const send = (frame: Schema.JsonObject) =>
          child.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
        const receive = (id: number, options?: { readonly timeoutMs?: number }) =>
          child.stdoutLine((line) => decodeFrame(line).id === id, options).pipe(Effect.map(decodeFrame));
        yield* send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "guide", version: "1" },
          },
        });
        expect(yield* receive(1)).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
        yield* send({ method: "notifications/initialized" });
        yield* send({ id: 2, method: "tools/list", params: {} });
        const { tools } = decodeList((yield* receive(2)).result);
        const names = tools.map(({ name }) => name);
        expect(names.filter((name) => name.startsWith("meta:templates:"))).toEqual([toolName, validateTool]);
        expect(names).not.toContain("apps:create");
        expect(names).not.toContain("meta:templates:describe");
        const emptyGroup = { type: "object", properties: {}, additionalProperties: false };
        expect(tools.find(({ name }) => name === toolName)?.inputSchema).toMatchObject({
          additionalProperties: false,
          properties: { args: emptyGroup, flags: emptyGroup },
        });

        yield* send({ id: 3, method: "tools/call", params: { name: toolName, arguments: {} } });
        const call = decodeCall((yield* receive(3, { timeoutMs: 60_000 })).result);
        expect(call.isError, JSON.stringify(call.structuredContent)).toBe(false);
        expect(call.structuredContent).toMatchObject({ command: toolName, ok: true });
        expect(call.structuredContent.result).toEqual(expected);
        yield* child.closeInput;
        expect(yield* child.result).toMatchObject({ exitCode: 0, stderr: "" });
      }),
  },
];
