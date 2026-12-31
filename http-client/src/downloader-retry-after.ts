/**
 * `Retry-After` handling for outbound HTTP retries.
 *
 * Only `429` and `503` carry an honored hint; a hint on any other status is
 * ignored rather than letting an origin dictate waits for failures Lando would
 * not retry anyway. The hint is honored up to {@link MAX_RETRY_AFTER_MS}
 * cumulatively across one request's retry loop; a hint that would push past
 * that budget fails immediately instead of being silently clamped, because
 * retrying earlier than the origin asked is exactly what the header forbids.
 */

import { MessageInfoEvent } from "@lando/sdk/events";
import type { RetryPolicy } from "@lando/sdk/probe";
import { EventService } from "@lando/sdk/services";
import { CurrentTaskDetail } from "@lando/sdk/task-progress";
import { Cause, DateTime, Duration, Effect, Exit, Option, Result } from "effect";
import * as Headers from "effect/http/Headers";

/**
 * Longest cumulative server-requested wait one request will sit through across
 * its retry attempts. Sixty seconds covers common rate-limit hints (for
 * example GitHub's `Retry-After: 60`) without allowing repeated hints across
 * attempts to stall a run past one minute. A hint that would exceed the
 * remaining budget fails fast and names the wait so the caller can retry when
 * it would work.
 */
export const MAX_RETRY_AFTER_MS = 60_000;

/** Total attempts permitted under `OnlineAcquisition` retry. */
export const ONLINE_ACQUISITION_MAX_ATTEMPTS = 3;

/** Shared retry policy for `OnlineAcquisition` downloads and metadata fetches. */
export const onlineAcquisitionRetryPolicy = (enabled: boolean, timeoutMs?: number): RetryPolicy => ({
  maxAttempts: enabled ? ONLINE_ACQUISITION_MAX_ATTEMPTS : 1,
  ...(enabled
    ? {
        delay: Duration.seconds(1),
        backoff: "exponential" as const,
        factor: 2,
        maxDelay: Duration.seconds(4),
      }
    : {}),
  ...(timeoutMs === undefined ? {} : { timeout: Duration.millis(timeoutMs) }),
});

/** Whether a parsed `Retry-After` wait fits the remaining cumulative 60 s budget. */
export const fitsRetryAfterBudget = (retryAfterMs: number | undefined, spentMs: number): boolean =>
  retryAfterMs === undefined || retryAfterMs <= 0 || spentMs + retryAfterMs <= MAX_RETRY_AFTER_MS;

/** Return the sole typed failure when the exit holds nothing else; defects and interrupts return `undefined`. */
export const soleFailError = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (Exit.isSuccess(exit) || exit.cause.reasons.length !== 1) return undefined;
  const [reason] = exit.cause.reasons;
  return reason !== undefined && Cause.isFailReason(reason) ? reason.error : undefined;
};

/** Publish a redacted retry progress line to `CurrentTaskDetail`, falling back to `EventService`. */
export const publishRetryDetail = Effect.fnUntraced(function* (body: string) {
  const sink = yield* CurrentTaskDetail;
  if (sink !== undefined) {
    yield* sink(body);
    return;
  }
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isSome(events)) {
    const timestamp = yield* DateTime.now;
    yield* events.value.publish(MessageInfoEvent.make({ body, timestamp })).pipe(Effect.ignore);
  }
});

const MAX_DISPLAY_WAIT_MS = 30 * 86_400_000;
const WAIT_UNITS: ReadonlyArray<readonly [number, string]> = [
  [86_400, "day"],
  [3_600, "hour"],
  [60, "minute"],
  [1, "second"],
];

const headerValue = (
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined => {
  if (headers === undefined) return undefined;
  if (name in headers) return headers[name];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
};

/**
 * Parse a response's `Retry-After` header into a wait in milliseconds.
 *
 * Returns `undefined` when the status does not carry an honored hint, the
 * header is absent, or the value is malformed (the caller then falls back to
 * the fixed retry policy). For an HTTP-date value, a valid `Date` response
 * header anchors the delta to the origin's clock so host clock skew cannot
 * turn a short wait into an immediate fail or premature retry; absent or
 * malformed `Date` falls back to `nowMs`. A date in the past yields `0`, never
 * a negative wait. Absurd values saturate to `Number.MAX_SAFE_INTEGER` so the
 * carried wait stays a finite, serializable number while still reading as "far
 * longer than Lando will wait".
 */
export const retryAfterMsFor = (
  status: number | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): number | undefined => {
  if (status !== 429 && status !== 503) return undefined;
  const value = headerValue(headers, "retry-after");
  if (value === undefined) return undefined;
  const parsed = Headers.parseRetryAfter(value);
  if (Result.isFailure(parsed)) return undefined;
  const dateHeader = parsed.success._tag === "DateTime" ? headerValue(headers, "date") : undefined;
  const serverDate = dateHeader === undefined ? undefined : Headers.parseHttpDate(dateHeader);
  const anchorMs =
    serverDate !== undefined && Result.isSuccess(serverDate)
      ? DateTime.toEpochMillis(serverDate.success)
      : nowMs;
  const millis = Duration.toMillis(Headers.retryAfterDelay(parsed.success, anchorMs));
  if (!Number.isFinite(millis) || millis > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, millis);
};

/**
 * Human wait text for messages and remediation, for example `30 seconds` or
 * `1 hour 1 minute`. Rounds fractional seconds up so real-world HTTP-date
 * deltas never print millisecond noise or understate a minimum wait.
 */
export const formatRetryAfterWait = (retryAfterMs: number): string => {
  if (retryAfterMs <= 0) return "0 seconds";
  // Display ceiling only; the structured wait stays exact.
  if (retryAfterMs > MAX_DISPLAY_WAIT_MS) return "more than 30 days";
  const parts: string[] = [];
  let remaining = Math.ceil(retryAfterMs / 1_000);
  for (const [unitSeconds, name] of WAIT_UNITS) {
    const count = Math.floor(remaining / unitSeconds);
    if (count === 0) continue;
    remaining -= count * unitSeconds;
    parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
  }
  return parts.join(" ");
};

/** Actionable remediation sentence naming a positive `Retry-After` wait. */
export const retryAfterRemediation = (retryAfterMs: number): string =>
  `The origin asked Lando to wait ${formatRetryAfterWait(retryAfterMs)} before retrying; wait at least that long.`;
