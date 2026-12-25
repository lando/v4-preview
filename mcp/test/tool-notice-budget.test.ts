import { expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { dispatchTool } from "../src/dispatch";
import { outcomeFromExit } from "../src/execute";
import { MAX_OUTBOUND_QUEUED_BYTES, TOOL_NOTICE_BYTES } from "../src/stdio-limits";
import { commandResult } from "../src/tool-result";

class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", {
  message: Schema.String,
  remediation: Schema.String,
}) {}

const changed = Array.from({ length: 4000 }, (_, i) => `fixture:changed-contract-for-service-${i}`);
const notice = { appPath: "/app", added: ["fixture:new"], changed };

test("omits a multibyte app path whose UTF-8 size exceeds 8 KiB", async () => {
  const appPath = `/${"界".repeat(2731)}`;
  const result = await Effect.runPromise(
    commandResult(
      { envelope: {}, ok: true, text: "{}" },
      { redactor: createRedactor("secrets"), notice: { appPath, added: ["fixture:new"], changed: [] } },
    ),
  );
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(result.content.at(1));
  expect(text).not.toContain("界");
  expect(text).toContain("fixture:new");
});

test("keeps all changed tool names when redaction shrinks the notice below the allowance", async () => {
  const token = "fixture".repeat(8);
  const changed = Array.from({ length: 1500 }, (_, index) => `${token}:${index}`);
  const redactor = createRedactor("secrets", { values: [token] });

  const result = await Effect.runPromise(
    commandResult(
      { envelope: {}, ok: true, text: "{}" },
      { redactor, notice: { appPath: "/app", added: [], changed } },
    ),
  );

  const block = result.content.at(1);
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(block);
  const listed = text.match(/\[redacted\]:\d+/g) ?? [];
  expect(listed.length).toBe(1500);
  expect(listed.join(",")).toBe(changed.map((_, index) => `[redacted]:${index}`).join(","));
  expect(text).not.toContain(token);
  expect(text).not.toContain("more tools not shown");
  expect(Buffer.byteLength(JSON.stringify(block)) + 1).toBeLessThanOrEqual(TOOL_NOTICE_BYTES);
});

test("omits whole tool names when expanding redaction uses up the notice allowance", async () => {
  const token = "fixture".repeat(8);
  const changed = Array.from({ length: 1500 }, (_, index) => `${token}:X-X-X-X:${index}`);
  const redactor = createRedactor("secrets", { values: [token, "X"] });

  const result = await Effect.runPromise(
    commandResult(
      { envelope: {}, ok: true, text: "{}" },
      { redactor, notice: { appPath: "/app", added: ["fixture:new"], changed } },
    ),
  );

  const block = result.content.at(1);
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(block);
  const names = /\[redacted\]:(?:\[redacted\]-){3}\[redacted\]:\d+/g;
  const listed = text.match(names) ?? [];
  // 1,089 expanded names leave 26 bytes; the next name needs 61.
  expect(listed.length).toBe(1089);
  expect(listed.join(",")).toBe(
    Array.from(
      { length: 1089 },
      (_, index) => `[redacted]:[redacted]-[redacted]-[redacted]-[redacted]:${index}`,
    ).join(","),
  );
  expect(text).toContain("Added tools: fixture:new.");
  expect(text).not.toContain(token);
  expect(text).not.toContain("X");
  expect(text).toContain("411 more tools not shown.");
  expect(Buffer.byteLength(JSON.stringify(block)) + 1).toBeLessThanOrEqual(TOOL_NOTICE_BYTES);
});

test("fits a 20,000-name notice with logarithmically many redaction calls", async () => {
  const added = Array.from({ length: 20_000 }, (_, index) => `fixture:${index}`);
  const maxCalls = 2 * Math.ceil(Math.log2(added.length)) + 2;
  const base = createRedactor("secrets");
  let calls = 0;
  const redactor = {
    ...base,
    redactString: (text: string) => {
      // Fail early if a regression would otherwise run thousands of redaction passes.
      expect(++calls).toBeLessThanOrEqual(maxCalls);
      return base.redactString(text);
    },
  };

  const result = await Effect.runPromise(
    commandResult(
      { envelope: {}, ok: true, text: "{}" },
      { redactor, notice: { appPath: "/app", added, changed: [] } },
    ),
  );

  const block = result.content.at(1);
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(block);
  expect(text).toContain("Added tools: fixture:0,");
  expect(text).toContain("more tools not shown.");
  expect(Buffer.byteLength(JSON.stringify(block)) + 1).toBeLessThanOrEqual(TOOL_NOTICE_BYTES);
});

const expectBoundedNotice = (
  result: { readonly content: ReadonlyArray<unknown>; readonly isError?: boolean | undefined },
  isError: boolean,
) => {
  const framed = JSON.stringify({ jsonrpc: "2.0", id: "i".repeat(1_048_300), result });
  expect(result.isError).toBe(isError);
  expect(Buffer.byteLength(framed) + 1).toBeLessThanOrEqual(MAX_OUTBOUND_QUEUED_BYTES);
  const block = result.content.at(1);
  expect(Buffer.byteLength(JSON.stringify(block)) + 1).toBeLessThanOrEqual(TOOL_NOTICE_BYTES);
  const { text } = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(block);
  const listed: string[] = text.match(/fixture:changed-contract-for-service-\d+/g) ?? [];
  expect(listed).toEqual(changed.slice(0, listed.length));
  expect(text).toContain("fixture:changed-contract-for-service-0");
  expect(text).toContain("fixture:new");
  expect(text).toContain(`${changed.length - listed.length} more`);
  expect(text).toContain("tools/list");
};

test.each([
  { id: "app:list", summary: "List", text: "r".repeat(3_635_000), isError: false },
  { id: "app:fail", summary: "Fail", text: "f".repeat(3_630_000), isError: true },
])(
  "fits a large catalog update beside a near-limit tool response and wide request id ($id)",
  async ({ id, summary, text, isError }) => {
    const redactor = createRedactor("secrets");
    const spec = { id, summary, resultSchema: Schema.String, run: () => Effect.succeed(text) };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const dispatched = yield* dispatchTool(
          { toolId: id },
          {
            registry: new Map([[id, { kind: "command", spec }]]),
            effective: new Set([id]),
            allowlistSource: "defaults",
            redactor,
            resultRedactor: () => Effect.succeed(redactor),
            execute: () =>
              isError
                ? Effect.flatMap(
                    Effect.exit(Effect.fail(new FixtureFailure({ message: text, remediation: "Retry." }))),
                    outcomeFromExit,
                  )
                : Effect.succeed({ _tag: "success", value: text }),
          },
        );
        return yield* commandResult(dispatched, { redactor, notice });
      }),
    );
    expectBoundedNotice(result, isError);
  },
);
