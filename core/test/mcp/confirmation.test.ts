import { expect, test } from "bun:test";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import { Deferred, Effect, Fiber, Layer, References, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  MCP_BUILT_IN_COMMAND_FACTS,
  mcpRegistryFromBuiltIns,
} from "../../src/cli/commands/meta/mcp-registry";
import { canConfirmCommand, requireConfirmation } from "../../src/cli/require-confirmation";
import { nonPromptingYesFlag } from "../../src/cli/spec/confirmation-flag";
import { serviceLayer } from "../../src/mcp-command-executor";

const fixture = (before: Effect.Effect<void> = Effect.void) => {
  let executions = 0;
  const presentable: boolean[] = [];
  const spec = {
    id: "app:rebuild",
    summary: "Rebuild",
    resultSchema: Schema.Struct({ executions: Schema.Number }),
    flags: { yes: { type: "boolean" } },
    run: (input: { readonly flags: Record<string, unknown> }) =>
      before.pipe(
        Effect.andThen(canConfirmCommand(input)),
        Effect.tap((value) =>
          Effect.sync(() => {
            presentable.push(value);
          }),
        ),
        Effect.andThen(
          requireConfirmation({
            commandId: "app:rebuild",
            yes: input.flags.yes === true,
            message: "Rebuild fixture-app and replace its services?",
          }),
        ),
        Effect.andThen(Effect.sync(() => ({ executions: ++executions }))),
      ),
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
            defaultAllowlist: [spec.id],
            apps: testAppGenerations(),
          }),
        ),
        RedactionService.layer,
      ),
    ),
  );
  return { layer, executions: () => executions, presentable: () => presentable };
};

test.each(["accept-true", "accept-false", "decline", "cancel", "reverse-failure"])(
  "elicitation maps %s to confirmation without tool cancellation",
  async (answer) => {
    const host = fixture();
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
          const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
          let reverse = yield* client.next;
          while (reverse.method !== "elicitation/create") reverse = yield* client.next;
          expect(reverse.params).toMatchObject({
            message: `app:rebuild on the app at ${process.cwd()}: Rebuild fixture-app and replace its services?`,
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean" } },
              required: ["confirm"],
            },
          });
          if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
            throw new Error("Expected reverse request id");
          if (answer === "reverse-failure")
            yield* client.send({
              jsonrpc: "2.0",
              id: reverse.id,
              error: { code: -32603, message: "Client declined to display the form." },
            });
          else
            yield* client.send({
              jsonrpc: "2.0",
              id: reverse.id,
              result: answer.startsWith("accept")
                ? { action: "accept", content: { confirm: answer === "accept-true" } }
                : { action: answer },
            });
          return yield* call.response;
        }),
      ).pipe(Effect.provide(host.layer)),
    );
    if (answer === "accept-true") {
      expect(response).toMatchObject({
        result: { isError: false, structuredContent: { ok: true, result: { executions: 1 } } },
      });
      expect(host.executions()).toBe(1);
    } else {
      expect(response).toMatchObject({
        result: {
          isError: true,
          structuredContent: {
            ok: false,
            error: {
              _tag: "CommandConfirmationError",
              reason: answer === "reverse-failure" ? "non-interactive" : "declined",
            },
          },
        },
      });
      expect(host.executions()).toBe(0);
    }
  },
);

test("elicitation without an answer declines at 120 seconds", async () => {
  const host = fixture();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        yield* TestClock.adjust("120 seconds");
        return yield* call.response;
      }),
    ).pipe(Effect.provide(host.layer), Effect.provide(TestClock.layer())),
  );
  expect(response).toMatchObject({
    result: {
      isError: true,
      structuredContent: { error: { _tag: "CommandConfirmationError", reason: "declined" } },
    },
  });
  expect(host.executions()).toBe(0);
});

const nonInteractive = {
  result: {
    isError: true,
    structuredContent: { error: { _tag: "CommandConfirmationError", reason: "non-interactive" } },
  },
};

test("invalid requests do not stop the client's answer to a pending elicitation", async () => {
  const host = fixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given a confirmation waiting on the client's elicitation answer.
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
          throw new Error("Expected reverse request id");
        // When valid JSON that is not a JSON-RPC message arrives before the answer.
        yield* client.raw(new TextEncoder().encode('42\n{"id":5}\n'));
        yield* client.send({
          jsonrpc: "2.0",
          id: reverse.id,
          result: { action: "accept", content: { confirm: true } },
        });
        // Then each gets an invalid-request reply and the answer still confirms the call.
        const response = yield* call.response;
        return { response, messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(host.layer)),
  );
  expect(observed.messages.filter((message) => message.id === null)).toEqual([
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
  ]);
  expect(observed.response).toMatchObject({
    result: { isError: false, structuredContent: { ok: true, result: { executions: 1 } } },
  });
  expect(host.executions()).toBe(1);
});

test("an elicitation pending when stdin ends resolves as non-interactive at once", async () => {
  const host = fixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given a confirmation waiting on the client's elicitation answer.
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        // When the client closes stdin without answering, and no virtual time passes.
        yield* client.close;
        // Then the call is answered as non-interactive and the session drains cleanly.
        const response = yield* call.response;
        return { response, exit: yield* Fiber.await(client.fiber) };
      }),
    ).pipe(Effect.provide(host.layer), Effect.provide(TestClock.layer())),
  );
  expect(observed.response).toMatchObject(nonInteractive);
  expect(observed.exit._tag).toBe("Success");
  expect(host.presentable()).toEqual([true]);
  expect(host.executions()).toBe(0);
});

test("an invalid frame reusing a pending elicitation's id does not keep it waiting past stdin's end", async () => {
  const host = fixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given a confirmation waiting on the client's elicitation answer.
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        // When an object carrying that id, but no result or error, arrives and stdin closes, with no
        // virtual time passing.
        yield* client.raw(new TextEncoder().encode(`${JSON.stringify({ id: reverse.id })}\n`));
        yield* client.close;
        // Then the call is still answered as non-interactive at once.
        const response = yield* call.response;
        return { response, exit: yield* Fiber.await(client.fiber) };
      }),
    ).pipe(Effect.provide(host.layer), Effect.provide(TestClock.layer())),
  );
  expect(observed.response).toMatchObject(nonInteractive);
  expect(observed.exit._tag).toBe("Success");
  expect(host.executions()).toBe(0);
});

// One operation per scheduler slice makes every fiber yield as often as Effect allows, so the
// answer cannot win on scheduling luck.
test.each([{ budget: "default" }, { budget: "one operation per slice" }])(
  "an elicitation answer the client sends just before closing stdin still confirms the call ($budget)",
  async ({ budget }) => {
    const host = fixture();
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Given a confirmation waiting on the client's elicitation answer.
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
          const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
          let reverse = yield* client.next;
          while (reverse.method !== "elicitation/create") reverse = yield* client.next;
          if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
            throw new Error("Expected reverse request id");
          // When the client writes its acceptance and closes stdin right away.
          yield* client.send({
            jsonrpc: "2.0",
            id: reverse.id,
            result: { action: "accept", content: { confirm: true } },
          });
          yield* client.close;
          // Then the acceptance read before EOF confirms the call, and the session drains cleanly.
          const response = yield* call.response;
          return { response, exit: yield* Fiber.await(client.fiber) };
        }),
      ).pipe(
        Effect.provide(host.layer),
        budget === "default" ? (effect) => effect : Effect.provideService(References.MaxOpsBeforeYield, 1),
      ),
    );
    expect(observed.response).toMatchObject({
      result: { isError: false, structuredContent: { ok: true, result: { executions: 1 } } },
    });
    expect(observed.exit._tag).toBe("Success");
    expect(host.executions()).toBe(1);
  },
);

test("a confirmation that starts after stdin ends is non-interactive without an elicitation", async () => {
  const gate = Effect.runSync(Deferred.make<void>());
  const host = fixture(Deferred.await(gate));
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Given a call that reaches its confirmation only after the client closed stdin.
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        yield* client.request("ping");
        yield* client.close;
        // When the command asks for confirmation.
        yield* Deferred.succeed(gate, undefined);
        // Then no elicitation is sent and the call is answered as non-interactive.
        const response = yield* call.response;
        return { response, exit: yield* Fiber.await(client.fiber), messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(host.layer), Effect.provide(TestClock.layer())),
  );
  expect(observed.response).toMatchObject(nonInteractive);
  expect(observed.exit._tag).toBe("Success");
  expect(observed.messages.filter((message) => message.method === "elicitation/create")).toEqual([]);
  expect(host.presentable()).toEqual([false]);
  expect(host.executions()).toBe(0);
});

test("escapes terminal controls in the app path without losing the confirmation", async () => {
  const host = fixture();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const call = yield* client.sendRequest("tools/call", {
          name: "app:rebuild",
          arguments: { appPath: "app\u001b[2J\u009b\nother" },
        });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        expect(reverse.params).toMatchObject({
          message: expect.stringContaining("app\\u001b[2J\\u009b\\u000aother"),
        });
        if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
          throw new TypeError("Missing request id");
        yield* client.send({
          jsonrpc: "2.0",
          id: reverse.id,
          result: { action: "decline" },
        });
        return yield* call.response;
      }),
    ).pipe(Effect.provide(host.layer)),
  );
  expect(response).toMatchObject({ result: { structuredContent: { error: { reason: "declined" } } } });
  expect(host.executions()).toBe(0);
});

test.each([false, true])(
  "no-capability preserves non-interactive refusal; yes=%s bypasses confirmation",
  async (yes) => {
    const host = fixture();
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio" }));
          const response = yield* client.request("tools/call", {
            name: "app:rebuild",
            arguments: { flags: { yes } },
          });
          return { response, messages: yield* client.messages };
        }),
      ).pipe(Effect.provide(host.layer)),
    );
    expect(observed.messages.filter((message) => message.method === "elicitation/create")).toEqual([]);
    expect(host.executions()).toBe(yes ? 1 : 0);
    expect(observed.response).toMatchObject({
      result: yes
        ? { isError: false, structuredContent: { ok: true } }
        : {
            isError: true,
            structuredContent: { error: { _tag: "CommandConfirmationError", reason: "non-interactive" } },
          },
    });
  },
);

test("yes bypasses elicitation even when the client supports it", async () => {
  const host = fixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(service.serve({ transport: "stdio" }), { elicitation: {} });
        const response = yield* client.request("tools/call", {
          name: "app:rebuild",
          arguments: { flags: { yes: true } },
        });
        return { response, messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(host.layer)),
  );
  expect(observed.response).toMatchObject({ result: { isError: false } });
  expect(observed.messages.filter((message) => message.method === "elicitation/create")).toEqual([]);
});

const builtInFixture = () => {
  const executions: Array<{ readonly id: string; readonly yes: unknown }> = [];
  const resultSchema = Schema.Struct({ executions: Schema.Number });
  const registry = mcpRegistryFromBuiltIns([
    {
      spec: {
        id: "app:share:stop",
        summary: "Stop a public tunnel session.",
        destructive: "mcp-only",
        flags: { yes: nonPromptingYesFlag },
        resultSchema,
        run: (input) =>
          Effect.sync(() => {
            executions.push({ id: "app:share:stop", yes: input.flags.yes });
            return { executions: executions.length };
          }),
      },
    },
    {
      spec: {
        id: "app:rebuild",
        summary: "Rebuild artifacts and restart the current app.",
        destructive: "always",
        flags: { yes: { type: "boolean", description: "Skip the confirmation prompt." } },
        resultSchema,
        run: (input) =>
          requireConfirmation({
            commandId: "app:rebuild",
            yes: input.flags.yes === true,
            message: "Rebuild fixture-app and replace its services?",
          }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                executions.push({ id: "app:rebuild", yes: input.flags.yes });
                return { executions: executions.length };
              }),
            ),
          ),
      },
    },
  ]);
  const layer = serviceLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          McpRuntimeConfig,
          McpRuntimeConfig.of({
            builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
            cwd: process.cwd(),
            env: { ...process.env },
            commandEntries: registry.commandEntries,
            defaultAllowlist: [],
            apps: testAppGenerations(),
          }),
        ),
        RedactionService.layer,
      ),
    ),
  );
  return { layer, executions: () => executions };
};

test("explicitly allowed non-prompting destructive built-in confirms over MCP", async () => {
  const host = builtInFixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", allow: ["app:share:stop"] }),
        );
        // No elicitation capability and no yes: refused before the command body.
        const refused = yield* client.request("tools/call", { name: "app:share:stop" });
        const accepted = yield* client.request("tools/call", {
          name: "app:share:stop",
          arguments: { flags: { yes: true } },
        });
        return { refused, accepted, messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(host.layer)),
  );
  expect(observed.refused).toMatchObject(nonInteractive);
  expect(observed.accepted).toMatchObject({ result: { isError: false } });
  expect(observed.messages.filter((message) => message.method === "elicitation/create")).toEqual([]);
  expect(host.executions()).toEqual([{ id: "app:share:stop", yes: true }]);
});

test("prompting destructive built-in elicits exactly once with its own message", async () => {
  const host = builtInFixture();
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", allow: ["app:rebuild"] }),
          { elicitation: {} },
        );
        const call = yield* client.sendRequest("tools/call", { name: "app:rebuild" });
        let reverse = yield* client.next;
        while (reverse.method !== "elicitation/create") reverse = yield* client.next;
        expect(reverse.params).toMatchObject({
          message: expect.stringContaining("Rebuild fixture-app and replace its services?"),
        });
        if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
          throw new Error("Expected reverse request id");
        yield* client.send({
          jsonrpc: "2.0",
          id: reverse.id,
          result: { action: "accept", content: { confirm: true } },
        });
        const response = yield* call.response;
        return { response, messages: yield* client.messages };
      }),
    ).pipe(Effect.provide(host.layer)),
  );
  expect(observed.response).toMatchObject({ result: { isError: false } });
  expect(observed.messages.filter((message) => message.method === "elicitation/create")).toHaveLength(1);
  expect(host.executions()).toEqual([{ id: "app:rebuild", yes: undefined }]);
});
