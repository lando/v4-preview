import { expect, test } from "bun:test";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { Effect, Schema } from "effect";
import { conforms } from "./schema-conformance";
import { resultObject, serverLayer, startServer } from "./server";

const name = "app:info";
const catalog = Schema.decodeUnknownSync(
  Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.JsonObject })),
  }),
);

const callCommand = async (input: Schema.JsonObject, requiredGroup?: "flags" | "args") => {
  let executions = 0;
  const entry: McpCommandEntry = {
    kind: "command",
    spec: {
      id: name,
      summary: "Inspect the app",
      flags: {
        detail: { type: "boolean", required: requiredGroup === "flags" },
        profile: { type: "record", description: "Typed values by name." },
      },
      args: { service: { type: "string", required: requiredGroup === "args" } },
      resultSchema: Schema.String,
      run: () =>
        Effect.sync(() => {
          executions++;
          return "inspected";
        }),
    },
  };
  const { inputSchema, result } = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* startServer();
      const { tools } = catalog(resultObject(yield* client.request("tools/list")));
      const tool = tools.find((tool) => tool.name === name);
      if (tool === undefined) throw new Error(`Missing advertised tool: ${name}`);
      const response = yield* client.request("tools/call", { name, arguments: input });
      return { inputSchema: tool.inputSchema, result: resultObject(response) };
    }).pipe(
      Effect.scoped,
      Effect.provide(serverLayer({ commandEntries: [entry], defaultAllowlist: [name] })),
    ),
  );
  return { inputSchema, result, executions };
};

const invalidInputs = (["flags", "args"] as const).flatMap((group) => [
  ...[5, "detail", [], null].map((value) => ({ path: group, input: { [group]: value } })),
  ...["unknown", "constructor", "toString", "__proto__"].map((key) => ({
    path: `${group}.${key}`,
    input: { [group]: { [key]: "value" } },
  })),
]);

test.each(invalidInputs)(
  "rejects command input outside tools/list schema at $path: $input",
  async ({ input, path }) => {
    const { inputSchema, result, executions } = await callCommand(input);
    expect(conforms(inputSchema, input)).toBe(false);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { _tag: "McpToolInputError", path } },
    });
    expect(executions).toBe(0);
  },
);

test.each([{ flags: { detail: true } }, { args: { service: "appserver" } }])(
  "executes command input with a declared key and the other group omitted: %j",
  async (input) => {
    const { inputSchema, result, executions } = await callCommand(input);
    expect(conforms(inputSchema, input)).toBe(true);
    expect(result).toMatchObject({ isError: false, structuredContent: { ok: true } });
    expect(executions).toBe(1);
  },
);

test("accepts a record input whose values are prompt answers", async () => {
  const input = {
    flags: { profile: { title: "Welcome", count: 2, enabled: true, tags: ["one", 2, false] } },
  };
  const { inputSchema, result, executions } = await callCommand(input);
  expect(conforms(inputSchema, input)).toBe(true);
  expect(inputSchema).toMatchObject({
    properties: {
      flags: {
        properties: {
          profile: {
            type: "object",
            description: "Typed values by name.",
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
  expect(result).toMatchObject({ isError: false, structuredContent: { ok: true } });
  expect(executions).toBe(1);
});

test.each([
  { profile: { nested: {} }, path: "flags.profile.nested" },
  { profile: { items: [{}] }, path: "flags.profile.items" },
  { profile: { count: null }, path: "flags.profile.count" },
  { profile: [], path: "flags.profile" },
  { profile: null, path: "flags.profile" },
])("rejects record input outside the prompt-answer schema: $path", async ({ profile, path }) => {
  const input = { flags: { profile } };
  const { inputSchema, result, executions } = await callCommand(input);
  expect(conforms(inputSchema, input)).toBe(false);
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { ok: false, error: { _tag: "McpToolInputError", path } },
  });
  expect(executions).toBe(0);
});

const requiredGroupCases = [
  { group: "flags", members: { detail: true } },
  { group: "args", members: { service: "appserver" } },
] as const;

test.each(
  requiredGroupCases.flatMap(({ group, members }) => [
    { group, input: {}, accepted: false },
    { group, input: { [group]: {} }, accepted: false },
    { group, input: { [group]: members }, accepted: true },
  ]),
)(
  "advertises $group as required and agrees with command admission: $input",
  async ({ group, input, accepted }) => {
    const { inputSchema, result, executions } = await callCommand(input, group);
    const conformsToSchema = conforms(inputSchema, input);
    expect(result.isError).toBe(!conformsToSchema);
    expect(conformsToSchema).toBe(accepted);
    expect(inputSchema.required).toEqual([group]);
    expect(executions).toBe(accepted ? 1 : 0);
  },
);
