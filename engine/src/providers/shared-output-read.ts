import type { ProviderError } from "@lando/sdk/services";
import { Context, Effect, Semaphore } from "effect";

/** The containers whose output one operation shows, by planned service or by native id. */
interface ShownContainers {
  readonly services: ReadonlyArray<string>;
  readonly containerIds: ReadonlyArray<string>;
}

/**
 * Lets an operation that opens several of an app's outputs learn their secrets in one read, before the
 * first line of any of them. Without it, each output is registered on its own.
 */
export class SharedOutputRead extends Context.Service<
  SharedOutputRead,
  {
    readonly shown: ShownContainers;
    /** Runs the first registration that succeeds, and none after it. */
    readonly once: (register: Effect.Effect<void, ProviderError>) => Effect.Effect<void, ProviderError>;
  }
>()("@lando/engine/SharedOutputRead") {}

export const makeSharedOutputRead = (shown: ShownContainers) =>
  Effect.map(Semaphore.make(1), (lock) => {
    let registered = false;
    return SharedOutputRead.of({
      shown,
      once: (register) =>
        lock.withPermits(1)(
          Effect.suspend(() =>
            registered
              ? Effect.void
              : Effect.map(register, () => {
                  registered = true;
                }),
          ),
        ),
    });
  });
