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
 * the backoff when it is longer, up to a cumulative per-download cap; a hint
 * that would exceed the remaining cap ends the run at once rather than
 * retrying earlier than the origin asked.
 */

import { mapFailureCause } from "@lando/sdk/command-result";
import { DownloadFetchError } from "@lando/sdk/errors";
import { runProbeDetailed } from "@lando/sdk/probe";
import { Duration, Effect, Exit, Option, Ref } from "effect";

import type { DownloadError } from "./downloader-errors.ts";
import { failureObservation } from "./downloader-failure.ts";
import {
  ONLINE_ACQUISITION_MAX_ATTEMPTS,
  fitsRetryAfterBudget,
  onlineAcquisitionRetryPolicy,
  soleFailError,
} from "./downloader-retry-after.ts";
import { isTransientDownloadFailure } from "./downloader-transient.ts";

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
type OnceVerdict =
  | { readonly verdict: "done" }
  | { readonly verdict: "retry"; readonly failure: DownloadFetchError };

/** The fetch failure when it is transient and fits the remaining `Retry-After` budget. */
const retryableFailure = <A>(
  exit: Exit.Exit<A, DownloadError>,
  retryAfterSpentMs: number,
): DownloadFetchError | undefined => {
  const failure = soleFailError(exit);
  if (failure?._tag !== "DownloadFetchError" || !isTransientDownloadFailure(failure)) return undefined;
  // A hint past the remaining budget is not clamped: retrying early is what it forbids.
  if (!fitsRetryAfterBudget(failure.retryAfterMs, retryAfterSpentMs)) return undefined;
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
  const maxAttempts = input.enabled ? ONLINE_ACQUISITION_MAX_ATTEMPTS : 1;
  const last = yield* Ref.make<Option.Option<Exit.Exit<A, DownloadError>>>(Option.none());
  let retryAfterSpentMs = 0;
  const once = Effect.gen(function* () {
    const attempt = yield* Ref.updateAndGet(input.attempts, (count) => count + 1);
    const exit = yield* Effect.exit(input.attempt);
    yield* Ref.set(last, Option.some(exit));
    const failure = retryableFailure(exit, retryAfterSpentMs);
    if (failure === undefined || attempt >= maxAttempts) return { verdict: "done" } satisfies OnceVerdict;
    return { verdict: "retry", failure } satisfies OnceVerdict;
  });
  yield* runProbeDetailed(
    {
      id: "downloader-transient-retry",
      policy: onlineAcquisitionRetryPolicy(input.enabled),
      classify: (value) => (value.verdict === "retry" ? "red" : "green"),
      // The policy delay stays a floor; a longer server hint wins.
      requestedDelay: ({ value }) =>
        value.verdict === "retry" && value.failure.retryAfterMs !== undefined
          ? Duration.millis(value.failure.retryAfterMs)
          : undefined,
      beforeRetry: ({ value }, info) => {
        if (value.verdict !== "retry") return Effect.void;
        const { failure } = value;
        if (failure.retryAfterMs !== undefined && failure.retryAfterMs > 0)
          retryAfterSpentMs += failure.retryAfterMs;
        // Name the wait in the notice when the server hint stretches past policy backoff.
        const waitMs = info.delayMs > info.policyDelayMs ? info.delayMs : undefined;
        return input.onRetry(
          failureObservation(failure, { includeRetryAfter: waitMs === undefined }),
          info.nextAttempt,
          info.maxAttempts,
          waitMs,
        );
      },
    },
    once,
  );

  const recorded = yield* Ref.get(last);
  if (Option.isNone(recorded)) return yield* Effect.die("internal: no download attempt ran");
  const exit = recorded.value;
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = soleFailError(exit);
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
