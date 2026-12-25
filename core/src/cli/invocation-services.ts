import { HostExecutionDefaults } from "@lando/engine/services/host-execution-context";
import { RendererHost, type RendererIO, isStdioRendererIO } from "@lando/renderer/io";
import { DeprecationRecorder, HostEnvironment, makeDeprecationRecorder } from "@lando/sdk/services";
import { LockHolder } from "@lando/state-store/lock-holder";
import { Effect } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { BUILT_IN_COMMAND_META_BY_ID, resolveTopLevelAliases } from "./built-in-command-meta";

/** How a user types the command (`lando start` for `app:start`), recorded on locks it holds. */
const holderCommandLabel = (commandId: string): string => {
  const meta = BUILT_IN_COMMAND_META_BY_ID[commandId];
  return `lando ${(meta === undefined ? undefined : resolveTopLevelAliases(meta)[0]) ?? commandId}`;
};

/**
 * Provides the invocation's host context, lock-holder label, and a fresh
 * deprecation recorder, so the run's deprecation uses are its own.
 */
export const withInvocationServices = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  invocation: {
    readonly command: string | undefined;
    readonly context: CliInvocationContext | undefined;
    readonly realIO: RendererIO;
    readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  },
) => {
  const { command, context, realIO, sourceEnv } = invocation;
  const withHost =
    context === undefined
      ? program
      : program.pipe(
          Effect.provideService(CliInvocation, context),
          Effect.provideService(HostExecutionDefaults, {
            cwd: context.cwd,
            env: context.env,
            platform: process.platform,
            ...(!isStdioRendererIO(realIO) && realIO.stdin !== undefined ? { stdin: realIO.stdin } : {}),
          }),
        );
  return withHost.pipe(
    Effect.provideService(HostEnvironment, context?.env ?? sourceEnv),
    Effect.provideService(RendererHost, { io: realIO, env: sourceEnv }),
    Effect.provideService(LockHolder, command === undefined ? {} : { command: holderCommandLabel(command) }),
    Effect.provideService(DeprecationRecorder, makeDeprecationRecorder()),
  );
};
