import { expect, test } from "bun:test";
import { dispatchTool } from "@lando/mcp/dispatch";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { MessageWarnEvent } from "@lando/sdk/events";
import { createRedactor } from "@lando/sdk/secrets";
import { EventService, Logger } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { FixtureFailure, callResult, serve } from "./warning-call-fixture";

test("dispatch defect logs mask tokens discovered in the command result", async () => {
  const secret = "private-result-only-credential";
  const id = "app:defect";
  const entry = {
    kind: "command",
    spec: {
      id,
      summary: "Return a result before stream projection fails.",
      resultSchema: Schema.String,
      run: () => Effect.succeed(secret),
      redactionTokens: (value) => [Schema.decodeUnknownSync(Schema.String)(value)],
      streamFrames: () => {
        throw new Error(`Late fixture defect ${secret}`);
      },
    },
  } satisfies McpCommandEntry;
  const debugCauses: unknown[] = [];
  const logger = Logger.of({
    debug: (_message, data) =>
      Effect.sync(() => {
        debugCauses.push(data?.cause);
      }),
    info: () => Effect.void,
    warn: () => Effect.void,
    error: () => Effect.void,
  });

  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: id },
      {
        registry: new Map([[id, entry]]),
        effective: new Set([id]),
        allowlistSource: "defaults",
        redactor: createRedactor("secrets"),
        resultRedactor: (tokens) => Effect.succeed(createRedactor("secrets", { values: tokens })),
        execute: () => entry.spec.run().pipe(Effect.map((value) => ({ _tag: "success" as const, value }))),
      },
    ).pipe(Effect.provideService(Logger, logger)),
  );

  expect(result.ok).toBe(false);
  expect(debugCauses).toEqual([expect.stringContaining("Late fixture defect [redacted]")]);
  expect(JSON.stringify(debugCauses)).not.toContain(secret);
});

test.each([true, false])("projects the warning identically in both wire copies (ok=%j)", async (ok) => {
  // Stored with its escape spelled out, printed decoded.
  const stored = String.raw`p\"qrs7`;
  const printed = 'p"qrs7';
  const secret = "private-credential";
  const warning = {
    code: "FIXTURE_SECRET",
    body: `${printed}Ax`,
    remediation: `Replace ${secret}.`,
    issues: [
      {
        path: ["API_TOKEN"],
        message: `Invalid value ${secret}.`,
        related: [
          { path: [secret], source: { layer: "local" as const, file: `/app/${secret}`, path: [secret] } },
        ],
      },
    ],
    context: {
      password: "lando",
      passwordBackup: "hunter2",
      apiToken: "landolando",
      [`${printed}token`]: "private-value",
      [secret]: secret,
      detail: "left[redacted]tail",
    },
  };
  const payload = "r".repeat(3_630_000);
  const id = "app:warns";
  const entry = {
    kind: "command" as const,
    spec: {
      id,
      summary: `${id} fixture`,
      resultSchema: Schema.Unknown,
      run: () =>
        Effect.gen(function* () {
          const events = yield* EventService;
          yield* events.publish(MessageWarnEvent.make({ ...warning, timestamp: yield* DateTime.now }));
          if (!ok) return yield* Effect.fail(new FixtureFailure({ message: payload, remediation: "Retry." }));
          return payload;
        }),
    },
  };
  const secrets = [stored, "Ax", "do", secret, "]tail"];
  const response = await Effect.runPromise(
    serve([entry], (client) => client.request("tools/call", { name: id }), { secrets }),
  );
  const result = callResult(response);
  const text = result.content[0]?.text ?? "";
  expect(result.isError).toBe(!ok);
  expect(text.length).toBeGreaterThanOrEqual(payload.length);
  expect(JSON.parse(text)).toEqual(
    Schema.decodeUnknownSync(Schema.Struct({ structuredContent: Schema.JsonObject }))(response.result)
      .structuredContent,
  );
  expect(result.structuredContent.warnings).toEqual([
    {
      code: warning.code,
      message: "[redacted][redacted]",
      remediation: "Replace [redacted].",
      issues: [
        {
          path: ["API_TOKEN"],
          message: "Invalid value [redacted].",
          related: [
            {
              path: ["[redacted]"],
              source: { layer: "local", file: "/app/[redacted]", path: ["[redacted]"] },
            },
          ],
        },
      ],
      context: {
        password: "[redacted]",
        passwordBackup: "[redacted]",
        apiToken: "[redacted]",
        "[redacted]token": "[redacted]",
        "[redacted]": "[redacted]",
        detail: "left[redacted]",
      },
    },
  ]);
  for (const token of [...secrets, "hunter2"]) {
    expect(text).not.toContain(token);
    expect(JSON.stringify(result.structuredContent)).not.toContain(token);
  }
});
