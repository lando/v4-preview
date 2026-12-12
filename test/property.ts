import { expect } from "bun:test";
import { Arbitrary, Effect } from "effect";

export const checkProperty = async <A>(
  input: Arbitrary.Arbitrary<A>,
  { seed, runs }: { readonly seed: number; readonly runs: number },
  assert: (value: A) => undefined,
): Promise<void> => {
  const salt = process.env.LANDO_PROPERTY_SEED;
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      input,
      (value) =>
        Effect.try({
          try: () => {
            assert(value);
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: salt === undefined ? seed : `${seed}:${salt}`, runs, concurrency: 1, maxDiscards: 0 },
    ),
  );
  if (result._tag === "Falsified" && result.failure._tag === "PropertyError") {
    // Preserve signed zero in the sample and the original multiline matcher diff.
    throw new Error(
      `Property falsified after ${result.runs} run(s) and ${result.shrinks} shrink(s)\n` +
        `Shrunk input: ${Bun.inspect(result.shrunkInput, { depth: 10 })}\n` +
        `Replay: ${result.replay}\n${result.failure.error}`,
    );
  }
  const failure = Arbitrary.formatCheckFailure(result);
  if (failure !== undefined) throw new Error(failure);
  expect(result).toEqual({ _tag: "Passed", runs, discards: 0 });
};
