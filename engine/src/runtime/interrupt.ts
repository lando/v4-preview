/**
 * Signal handling — bridge `SIGINT` (and `SIGTERM` where appropriate) to
 * `Effect.interrupt` on the running fiber.
 *
 * The native CLI dispatcher installs a signal handler that calls
 * `Effect.interrupt` on the running fiber. Providers' resource scopes
 * finalize automatically.
 *
 * Embedding hosts opt into this via `installSignalHandlers: true`. Off by
 * default in library mode so the host owns its own signal model.
 *
 */
import { Context, Effect, type Fiber, type Scope } from "effect";

import { defaultInterruptSignals } from "./process-signals.ts";

/** Host cancellation that remains observable during a successful scope's teardown. */
export const RuntimeShutdownSignal = Context.Reference<AbortSignal | undefined>(
  "@lando/engine/RuntimeShutdownSignal",
  { defaultValue: () => undefined },
);

export interface InstallSignalHandlersOptions {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  /**
   * Signals to handle. Defaults to the CLI signal set.
   */
  readonly signals?: ReadonlyArray<NodeJS.Signals>;
}

export const installSignalHandlers = Effect.fnUntraced(function* (
  options: InstallSignalHandlersOptions,
): Effect.fn.Return<void, never, Scope.Scope> {
  const signals = Array.from(new Set(options.signals ?? defaultInterruptSignals()));
  const interruptor = options.fiber.id;
  const handlers = signals.map((signal) => {
    const handler = () => {
      options.fiber.interruptUnsafe(interruptor);
    };
    (process as NodeJS.EventEmitter).on(signal, handler);
    return { signal, handler };
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { signal, handler } of handlers) (process as NodeJS.EventEmitter).off(signal, handler);
    }),
  );
});
