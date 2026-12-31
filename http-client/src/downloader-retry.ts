/**
 * Bounded transient retry for one verified download, driven by `runProbeDetailed`.
 *
 * Each attempt is a complete scoped transfer (GET + body + verify + persist),
 * so a failed attempt's response, temp file, and file handle are released
 * before backoff and the next GET. Only failures recorded as transient by the
 * error mapping are retried; everything else ends the run on its first
 * failure. Interruption is never retried. No overall deadline applies: three
 * attempts bound the request count, so a slow failure can take three
 * transport waits plus backoff. A `429`/`503` `Retry-After` hint replaces
 * the backoff when it is longer, up to a cap; a hint past the cap ends the
 * run at once rather than retrying earlier than the origin asked.
 */

import { mapFailureCause } from "@lando/sdk/command-result";
import { DownloadFetchError } from "@lando/sdk/errors";
import { type RetryPolicy, runProbeDetailed } from "@lando/sdk/probe";
import { Cause, Duration, Effect, Exit, Option, Ref } from "effect";

import type { DownloadError } from "./downloader-errors.ts";
import { failureObservation } from "./downloader-failure.ts";
import { MAX_RETRY_AFTER_MS } from "./downloader-retry-after.ts";
import { isTransientDownloadFailure } from "./downloader-transient.ts";

const MAX_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 1_000;
const BACKOFF_FACTOR = 2;
const MAX_BACKOFF_MS = 4_000;

const TRANSIENT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: MAX_ATTEMPTS,
  delay: Duration.millis(INITIAL_BACKOFF_MS),
  backoff: "exponential",
  factor: BACKOFF_FACTOR,
  maxDelay: Duration.millis(MAX_BACKOFF_MS),
};

const policyBackoffMs = (attempt: number): number =>
  Math.min(INITIAL_BACKOFF_MS * BACKOFF_FACTOR ** (attempt - 1), MAX_BACKOFF_MS);

const SINGLE_ATTEMPT_POLICY: RetryPolicy = { maxAttempts: 1 };

interface TransientRetryInput<A> {
  readonly enabled: boolean;
  /** Counts network attempts; read by the caller for the post-download event. */
  readonly attempts: Ref.Ref<number>;
  /** One complete, self-scoped transfer attempt. */
  readonly attempt: Effect.Effect<A, DownloadError>;
  /** Published before backing off for the next attempt. */
  readonly onRetry: (
    reason: string,
    nextAttempt: number,
    maxAttempts: number,
    waitMs?: number,
  ) => Effect.Effect<void>;
}

/** What one attempt reports back to the probe driver. */
interface OnceVerdict {
  readonly verdict: "retry" | "done";
  readonly retryAfterMs?: number | undefined;
}

/** The typed error when the cause holds nothing else; defects and interrupts are never retried or rewritten. */
const soleFailure = <A>(exit: Exit.Exit<A, DownloadError>): DownloadError | undefined => {
  if (Exit.isSuccess(exit) || exit.cause.reasons.length !== 1) return undefined;
  const [reason] = exit.cause.reasons;
  return reason !== undefined && Cause.isFailReason(reason) ? reason.error : undefined;
};

/** The fetch failure when it is transient and worth another attempt. */
const retryableFailure = <A>(exit: Exit.Exit<A, DownloadError>): DownloadFetchError | undefined => {
  const failure = soleFailure(exit);
  if (failure?._tag !== "DownloadFetchError" || !isTransientDownloadFailure(failure)) return undefined;
  // A hint past the cap is not clamped: retrying early is what it forbids.
  if (failure.retryAfterMs !== undefined && failure.retryAfterMs > MAX_RETRY_AFTER_MS) return undefined;
  return failure;
};

/** Stamp the attempt count onto a final fetch failure; exhausted transient runs say so. */
const annotateFailure = (error: DownloadError, attempts: number, exhausted: boolean) =>
  error._tag === "DownloadFetchError"
    ? new DownloadFetchError({
        message: exhausted ? `${error.message} Gave up after ${attempts} attempts.` : error.message,
        reason: error.reason,
        transportCode: error.transportCode,
        urlOrigin: error.urlOrigin,
        status: error.status,
        retryAfterMs: error.retryAfterMs,
        trustCause: error.trustCause,
        remediation: error.remediation,
        cause: error.cause,
        attempts,
      })
    : error;

export const runWithTransientRetry = Effect.fnUntraced(function* <A>(
  input: TransientRetryInput<A>,
): Effect.fn.Return<A, DownloadError> {
  const maxAttempts = input.enabled ? MAX_ATTEMPTS : 1;
  const last = yield* Ref.make<Option.Option<Exit.Exit<A, DownloadError>>>(Option.none());
  const once = Effect.gen(function* () {
    const attempt = yield* Ref.updateAndGet(input.attempts, (count) => count + 1);
    const exit = yield* Effect.exit(input.attempt);
    yield* Ref.set(last, Option.some(exit));
    const failure = retryableFailure(exit);
    if (failure === undefined || attempt >= maxAttempts) return { verdict: "done" } satisfies OnceVerdict;
    // A hint longer than the normal policy backoff is named in the notice so a
    // long wait does not read as a hang.
    const floorMs = policyBackoffMs(attempt);
    const waitMs =
      failure.retryAfterMs !== undefined && failure.retryAfterMs > floorMs ? failure.retryAfterMs : undefined;
    yield* input.onRetry(
      failureObservation(failure, { includeRetryAfter: waitMs === undefined }),
      attempt + 1,
      maxAttempts,
      waitMs,
    );
    return { verdict: "retry", retryAfterMs: failure.retryAfterMs } satisfies OnceVerdict;
  });
  yield* runProbeDetailed(
    {
      id: "downloader-transient-retry",
      policy: input.enabled ? TRANSIENT_RETRY_POLICY : SINGLE_ATTEMPT_POLICY,
      classify: (value) => (value.verdict === "retry" ? "red" : "green"),
      // The policy delay stays a floor; a longer server hint wins.
      requestedDelay: ({ value }) =>
        value.retryAfterMs === undefined ? undefined : Duration.millis(value.retryAfterMs),
    },
    once,
  );

  const recorded = yield* Ref.get(last);
  if (Option.isNone(recorded)) return yield* Effect.die("internal: no download attempt ran");
  const exit = recorded.value;
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = soleFailure(exit);
  if (failure === undefined) return yield* Effect.failCause(exit.cause);
  const attempts = yield* Ref.get(input.attempts);
  const exhausted =
    input.enabled &&
    attempts >= maxAttempts &&
    failure._tag === "DownloadFetchError" &&
    isTransientDownloadFailure(failure);
  return yield* Effect.failCause(
    mapFailureCause(exit.cause, (error) => annotateFailure(error, attempts, exhausted)),
  );
});
