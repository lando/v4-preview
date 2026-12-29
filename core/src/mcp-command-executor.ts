import { type McpCommandExecution, McpCommandExecutor, type McpCommandExecutorShape } from "@lando/mcp/port";
import { McpService } from "@lando/mcp/service";
import { RedactionService } from "@lando/redaction/service";
import type { CompletedCommandResult } from "@lando/sdk/command-result";
import type { LandoInUseError } from "@lando/sdk/errors";
import { type Context, Effect, type Exit, Layer } from "effect";
import { makeNestedCommandInvocation, runCommandLifecycle } from "./cli/command-lifecycle";

const executeNestedCommand = <A, E, R>(
  redaction: Context.Service.Shape<typeof RedactionService>,
  command: Effect.Effect<A, E, R>,
  execution: McpCommandExecution<A>,
): Effect.Effect<Exit.Exit<CompletedCommandResult<A>, E | LandoInUseError>, never, R> =>
  makeNestedCommandInvocation(execution.commandId, {
    argv: execution.argv,
    args: execution.args,
    flags: execution.flags,
    ...(execution.flagDefinitions === undefined ? {} : { flagDefinitions: execution.flagDefinitions }),
    ...(execution.cwd === undefined ? {} : { cwd: execution.cwd }),
  }).pipe(
    Effect.flatMap((invocation) =>
      runCommandLifecycle(command, {
        invocation,
        ...(execution.completion === undefined ? {} : { completion: execution.completion }),
      }),
    ),
    Effect.provideService(RedactionService, redaction),
  );

export const layer: Layer.Layer<McpCommandExecutor, never, RedactionService> = Layer.effect(
  McpCommandExecutor,
  Effect.map(RedactionService, (redaction) => {
    const execute: McpCommandExecutorShape["execute"] = (command, execution) =>
      executeNestedCommand(redaction, command, execution);
    return McpCommandExecutor.of({ execute });
  }),
);

export const serviceLayer = McpService.layer.pipe(Layer.provide(layer));
