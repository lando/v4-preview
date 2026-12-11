import type { SqlCredentialApplyError } from "@lando/sdk/errors";
import { runProbeDetailed } from "@lando/sdk/probe";
import type { DatabaseConnection } from "@lando/sdk/schema";
import { Duration, Effect, Result } from "effect";

/**
 * How long read-only credential checks keep retrying a database that is still starting or
 * recovering. Attempts are at least one delay apart, so the window, not the attempt count, ends
 * the retries.
 */
export const credentialRetryWindow = (family: DatabaseConnection["family"]) => {
  const windowMs = family === "postgres" ? 8_000 : 24_000;
  const delay = Duration.millis(250);
  return { windowMs, delay, maxAttempts: windowMs / Duration.toMillis(delay) + 1 };
};

/**
 * Repeats a read-only check while its client fails transiently, for the family's retry window.
 * Pass only reads: a check after a write repeats without repeating the write, so a server that
 * briefly stops answering logins right after the write does not end an otherwise applied change.
 */
export const retryTransientRead = Effect.fnUntraced(function* <A>(input: {
  readonly id: string;
  readonly family: DatabaseConnection["family"];
  readonly read: Effect.Effect<A, SqlCredentialApplyError>;
  /** The failure when the window closes before any attempt finished. */
  readonly unfinished: SqlCredentialApplyError;
}) {
  const { windowMs, delay, maxAttempts } = credentialRetryWindow(input.family);
  const { last } = yield* runProbeDetailed(
    {
      id: input.id,
      policy: { maxAttempts, delay, timeout: Duration.millis(windowMs) },
      classify: (result) => (Result.isFailure(result) ? "red" : "green"),
    },
    input.read.pipe(
      Effect.map((value) => Result.succeed(value)),
      Effect.catchIf(
        (error) => error.kind === "transient",
        (error) => Effect.succeed(Result.fail(error)),
      ),
    ),
  );
  if (last === undefined) return yield* input.unfinished;
  return yield* Effect.fromResult(last.value);
});
