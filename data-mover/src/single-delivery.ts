import { DataTransferError } from "@lando/sdk/errors";
import { Effect, type Scope } from "effect";

type State = "ready" | "delivered" | "closed";

export const refuseDelivery = (message: string) =>
  new DataTransferError({
    operation: "deliver",
    message,
    remediation: "Run the command again to prepare the payload from its source.",
  });

/** Lets `run` start once, and only while the caller's scope is open. */
export const singleDelivery = Effect.fnUntraced(function* <A, E, R>(
  run: Effect.Effect<A, E, R>,
): Effect.fn.Return<Effect.Effect<A, E | DataTransferError, R>, never, Scope.Scope> {
  let state: State = "ready";
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      state = "closed";
    }),
  );
  return Effect.suspend((): Effect.Effect<A, E | DataTransferError, R> => {
    switch (state) {
      case "ready":
        state = "delivered";
        return run;
      case "delivered":
        return Effect.fail(refuseDelivery("The prepared transfer was already delivered."));
      case "closed":
        return Effect.fail(refuseDelivery("The prepared transfer was used after its scope closed."));
      default:
        return state satisfies never;
    }
  });
});
