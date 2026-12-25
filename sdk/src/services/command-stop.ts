import { Context, Effect } from "effect";

// ==== Graceful stop for commands that run until stopped ====

/**
 * A request, from the host running the command, to finish open-ended work and return the
 * normal result. A command whose only end is a stop request (a log follower, a foreground
 * environment held until its caller is done) races that work against `requested`, then
 * returns as if the work ended by itself. `requested` completes once a stop is requested and
 * at once on every later read; by default no stop is ever requested.
 *
 * This is not cancellation: a cancelled command is interrupted and returns no result. MCP
 * requests a stop when its client closes stdin; the CLI does not, so Ctrl+C still cancels.
 */
export const CommandStop = Context.Reference<{
  readonly requested: Effect.Effect<void>;
}>("@lando/core/CommandStop", {
  defaultValue: () => ({ requested: Effect.never }),
});

export type CommandStopShape = typeof CommandStop.Service;
