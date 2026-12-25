import { Context, Effect, Semaphore } from "effect";

export const makePromptDelivery = () => {
  const terminal = Semaphore.makeUnsafe(1);
  let leased = false;
  return {
    isLeased: () => leased,
    deliver: <A, E, R>(body: Effect.Effect<A, E, R>) => terminal.withPermits(1)(body),
    lease: <A, E, R>(body: Effect.Effect<A, E, R>) =>
      terminal.withPermits(1)(
        Effect.sync(() => {
          leased = true;
        }).pipe(
          Effect.andThen(body),
          Effect.ensuring(
            Effect.sync(() => {
              leased = false;
            }),
          ),
        ),
      ),
  };
};

export const PromptDelivery = Context.Reference<ReturnType<typeof makePromptDelivery> | undefined>(
  "@lando/core/PromptDelivery",
  { defaultValue: () => undefined },
);
