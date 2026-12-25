import type { McpTransportError } from "@lando/sdk/errors";
import { Deferred, Effect, type Scope, Stdio } from "effect";
import { guardStdio } from "./stdio-guard";

export const withStdioConnection = <E, R>(
  configure: (stdio: Stdio.Stdio, inputEnded: Deferred.Deferred<void>) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E | McpTransportError, Exclude<R, Scope.Scope> | Stdio.Stdio> =>
  Effect.scoped(
    Effect.gen(function* () {
      const terminal = yield* Deferred.make<void, McpTransportError>();
      const guarded = yield* guardStdio(yield* Stdio.Stdio, terminal);
      // The server reads stdin while setup still runs, so a transport failure or the EOF drain
      // deadline ends the session even when setup stalls. Close admission before scoped setup
      // resources begin their teardown.
      yield* Effect.raceFirst(
        Deferred.await(terminal),
        configure(guarded.stdio, guarded.inputEnded).pipe(Effect.andThen(Deferred.await(terminal))),
      ).pipe(Effect.onExit(() => guarded.close));
    }),
  );
