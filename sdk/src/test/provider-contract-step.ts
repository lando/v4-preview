import { Duration, Effect } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { mapProviderOrContractFailure } from "./_shared.ts";

export const providerContractStep =
  (step: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* Effect.logDebug("Provider contract step started").pipe(Effect.annotateLogs({ step }));
      const [elapsed, value] = yield* effect.pipe(
        mapFailures(mapProviderOrContractFailure(step)),
        Effect.timed,
      );
      yield* Effect.logDebug("Provider contract step completed").pipe(
        Effect.annotateLogs({ step, elapsedMs: Duration.toMillis(elapsed) }),
      );
      return value;
    });
