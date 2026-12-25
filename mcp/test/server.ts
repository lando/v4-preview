import { McpCommandExecutor } from "@lando/mcp/port";
import { McpRuntimeConfig, type McpRuntimeConfigShape, McpService } from "@lando/mcp/service";
import { startStdioClient } from "@lando/mcp/testing";
import { RedactionService, type RedactionServiceShape, makeRedactionService } from "@lando/redaction/service";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Effect, Layer, Queue, Schema, Stream } from "effect";

export const serverLayer = (
  config: Partial<McpRuntimeConfigShape> = {},
  secrets: ReadonlyArray<string> = [],
  redaction?: RedactionServiceShape,
) =>
  McpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          McpRuntimeConfig,
          McpRuntimeConfig.of({
            cwd: process.cwd(),
            env: { ...process.env },
            builtInCommands: TEST_BUILT_IN_COMMANDS,
            commandEntries: [],
            defaultAllowlist: [],
            apps: testAppGenerations(),
            ...config,
          }),
        ),
        Layer.succeed(
          McpCommandExecutor,
          McpCommandExecutor.of({
            execute: (command, execution) =>
              Effect.exit(
                command.pipe(
                  Effect.map((value) =>
                    resolveCommandCompletion(execution.commandId, value, execution.completion),
                  ),
                ),
              ),
          }),
        ),
        Layer.effect(
          RedactionService,
          Effect.gen(function* () {
            const service = redaction ?? makeRedactionService();
            yield* service.registerValues(secrets);
            return service;
          }),
        ),
      ),
    ),
  );

export const startServer = Effect.fnUntraced(function* (
  capabilities: Schema.JsonObject = {},
  maxConcurrent?: number,
) {
  const service = yield* McpService;
  return yield* startStdioClient(
    service.serve({ transport: "stdio", ...(maxConcurrent === undefined ? {} : { maxConcurrent }) }),
    capabilities,
  );
});

export const eventLayer = (events: LandoEvent[]) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.make<LandoEvent>(),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    }),
  );

export const resultObject = (message: Schema.JsonObject) =>
  Schema.decodeUnknownSync(Schema.JsonObject)(message.result);
export const toolErrorObject = (message: Schema.JsonObject) => {
  const result = Schema.decodeUnknownSync(
    Schema.Struct({
      isError: Schema.Literal(true),
      structuredContent: Schema.Struct({ error: Schema.JsonObject }),
    }),
  )(message.result);
  return result.structuredContent.error;
};

import { resolveCommandCompletion } from "@lando/sdk/command-result";
import { TEST_BUILT_IN_COMMANDS, testAppGenerations } from "../src/testing.ts";
