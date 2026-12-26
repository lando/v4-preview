/**
 * MCP retained-runtime command execution seam.
 *
 * `makeNestedExecute` is the `McpExecute` the dispatch loop hands each tool
 * call: it runs a resolved command as a NESTED invocation against the session's
 * single retained runtime (`runtimeContext`) and the per-request stream sink,
 * translating the command lifecycle `Exit` into a `CommandResultOutcome`.
 * Interrupts (cancellation) propagate; this seam must not swallow them.
 */

import { OperationDiscovery, withAppDiscovery, withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import {
  type CommandResultOutcome,
  type CompletedCommandResult,
  failureOutcomeFromCause,
  normalizeDefect,
  orDieWithRole,
} from "@lando/sdk/command-result";
import { RuntimeCwd, StreamFrameSink } from "@lando/sdk/services";
import { Cause, type Context, Effect, Exit } from "effect";
import type { McpExecute } from "./dispatch";
import type { McpCommandExecutorShape } from "./port";

export const outcomeFromExit = (
  exit: Exit.Exit<CompletedCommandResult<unknown>, unknown>,
): Effect.Effect<CommandResultOutcome> => {
  if (exit._tag === "Success") {
    return Effect.succeed(exit.value);
  }
  if (Cause.hasInterruptsOnly(exit.cause)) return Effect.interrupt;
  return Effect.succeed(failureOutcomeFromCause(exit.cause, normalizeDefect));
};

export const makeNestedExecute = (
  runtimeContext: Context.Context<unknown>,
  output: {
    readonly sink: Context.Service.Shape<typeof StreamFrameSink>;
    readonly finish: () => Effect.Effect<void>;
    readonly sessionCwd?: string;
  },
  executor: McpCommandExecutorShape,
): McpExecute =>
  Effect.fnUntraced(
    function* (entry, runInput) {
      const withSession =
        output.sessionCwd === undefined ? runInput : { ...runInput, sessionCwd: output.sessionCwd };
      const bound = yield* Effect.exit(
        entry.spec.bindInput === undefined ? Effect.succeed(withSession) : entry.spec.bindInput(withSession),
      );
      if (bound._tag === "Failure") return yield* outcomeFromExit(Exit.failCause(bound.cause));
      const input =
        output.sessionCwd === undefined ? bound.value : { ...bound.value, sessionCwd: output.sessionCwd };
      const cwd = runInput.appPath ?? (yield* RuntimeCwd);
      const completion = entry.spec.completion;
      const command = entry.spec.run(input);
      const rootAwareCommand =
        runInput.appPath === undefined
          ? command
          : command.pipe(Effect.provideService(RuntimeCwd, runInput.appPath));
      // Reuse the call's discovery memo; without one, this execution owns a fresh memo.
      const callDiscovery = yield* Effect.serviceOption(OperationDiscovery);
      const discover = callDiscovery._tag === "Some" ? withDiscoveryCwd : withAppDiscovery;
      let snapshot: Pick<Parameters<McpCommandExecutorShape["execute"]>[1], "argv" | "args" | "flags">;
      switch (entry.kind) {
        case "tooling":
          snapshot = { argv: [], args: {}, flags: {} };
          break;
        case "command":
          snapshot = { argv: input.parsedArgv ?? input.argv, args: input.args, flags: input.flags };
          break;
        default:
          return entry satisfies never;
      }
      const exit = yield* discover(
        cwd,
        executor.execute(
          rootAwareCommand.pipe(
            Effect.scoped,
            Effect.ensuring(Effect.suspend(output.finish).pipe(orDieWithRole("cleanup"))),
          ),
          {
            commandId: entry.spec.id,
            ...snapshot,
            ...(entry.kind === "command" && entry.spec.flags !== undefined
              ? { flagDefinitions: entry.spec.flags }
              : {}),
            ...(runInput.appPath === undefined ? {} : { cwd: runInput.appPath }),
            ...(completion === undefined ? {} : { completion: (value) => completion(value, input) }),
          },
        ),
      );
      return yield* outcomeFromExit(exit);
    },
    Effect.provide(runtimeContext),
    Effect.provideService(StreamFrameSink, output.sink),
  );
