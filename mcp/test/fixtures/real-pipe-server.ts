import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { TEST_BUILT_IN_COMMANDS } from "@lando/mcp/testing";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import * as RendererStdio from "@lando/renderer/stdio";
import { McpTransportError } from "@lando/sdk/errors";
import { CommandStop } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { testAppGenerations } from "../../src/testing.ts";
import { TestMcpCommandExecutor } from "../executor";

// Diagnostics are a test-only side channel; stdout belongs exclusively to MCP.
const record = (value: Schema.JsonObject) =>
  Effect.sync(() => {
    process.stderr.write(`${JSON.stringify(value)}\n`);
  });

// The tool follows until stdin ends, like a log follower; the resource is a slow, finite read.
const follow = (kind: "tool" | "resource", until: Effect.Effect<void>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.yieldNow.pipe(Effect.andThen(record({ event: "finalized", kind }))),
      );
      yield* record({ event: "started", kind });
      yield* until;
      return {};
    }),
  );

const services = McpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TestMcpCommandExecutor,
      Layer.succeed(RedactionService, makeRedactionService()),
      Layer.succeed(McpRuntimeConfig, {
        builtInCommands: TEST_BUILT_IN_COMMANDS,
        cwd: process.cwd(),
        env: { ...process.env },
        commandEntries: [
          {
            kind: "command" as const,
            spec: {
              id: "app:logs",
              summary: "Follow until stdin ends",
              resultSchema: Schema.Struct({}),
              run: () => CommandStop.pipe(Effect.flatMap((stop) => follow("tool", stop.requested))),
            },
          },
          {
            kind: "command" as const,
            spec: {
              id: "app:info",
              summary: "Return a deterministic payload",
              resultSchema: Schema.Struct({ value: Schema.String, items: Schema.Array(Schema.Number) }),
              run: () => Effect.succeed({ value: "real-pipe", items: [2, 7] }),
            },
          },
          {
            kind: "command" as const,
            spec: {
              id: "app:exec",
              summary: "Queued behind the follow call",
              resultSchema: Schema.Struct({}),
              run: () => record({ event: "queuedExecuted" }).pipe(Effect.as({})),
            },
          },
        ],
        defaultAllowlist: ["app:logs", "app:info", "app:exec"],
        apps: testAppGenerations(
          Layer.effectDiscard(
            Effect.addFinalizer(() =>
              Effect.yieldNow.pipe(Effect.andThen(record({ event: "finalized", kind: "runtime" }))),
            ),
          ),
        ),
        resources: [
          {
            uri: "lando://real-pipe/follow",
            name: "Follow",
            description: "Resource with yielding cleanup",
            resultSchema: Schema.Struct({}),
            read: follow("resource", Effect.sleep("3 seconds")),
          },
        ],
      }),
    ),
  ),
);

const sigterm = Effect.callback<never>((resume) => {
  const signals: NodeJS.EventEmitter = process;
  const onSignal = () => resume(Effect.interrupt);
  signals.once("SIGTERM", onSignal);
  return Effect.sync(() => signals.removeListener("SIGTERM", onSignal));
});
const serve = Effect.scoped(
  Effect.gen(function* () {
    const service = yield* McpService;
    yield* service.serve({ transport: "stdio", maxConcurrent: 1 });
  }),
).pipe(Effect.provide(services), Effect.provide(RendererStdio.layer));

// Effect.never alone need not hold Bun's event loop open after stdin closes.
// A broken shutdown must time out in the parent, not masquerade as a clean exit.
const keepalive = setInterval(() => {}, 1_000);
Effect.runPromiseExit(Effect.raceFirst(sigterm, serve))
  .then((exit) => {
    if (Exit.isSuccess(exit)) return Effect.runPromise(record({ event: "serverExit", exit: "Success" }));
    const interruptedOnly = Cause.hasInterruptsOnly(exit.cause);
    const failure = Cause.findErrorOption(exit.cause);
    const error =
      Option.isSome(failure) && failure.value instanceof McpTransportError ? failure.value : undefined;
    if (!interruptedOnly) process.exitCode = 1;
    return Effect.runPromise(
      record({
        event: "serverExit",
        exit: "Failure",
        interruptedOnly,
        ...(error === undefined
          ? {}
          : { error: { _tag: error._tag, message: error.message, remediation: error.remediation } }),
      }),
    );
  })
  .finally(() => clearInterval(keepalive));
