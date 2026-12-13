import { Result } from "effect";

/** The failure a lowering returned; fails the test when it succeeded. */
export const loweringFailure = <A, E>(result: Result.Result<A, E>): E =>
  Result.getOrThrow(Result.flip(result));
