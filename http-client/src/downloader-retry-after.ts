/**
 * `Retry-After` handling for verified downloads.
 *
 * Only `429` and `503` carry an honored hint; a hint on any other status is
 * ignored rather than
 * letting an origin dictate waits for failures Lando would not retry anyway.
 * The hint is honored up to {@link MAX_RETRY_AFTER_MS}; a longer hint fails
 * the download immediately instead of being silently clamped, because
 * retrying earlier than the origin asked is exactly what the header forbids.
 */

import { Duration, Result } from "effect";
import * as Headers from "effect/http/Headers";

/**
 * Longest server-requested wait a download will sit through between attempts.
 * Sixty seconds covers the common rate-limit hint (for example GitHub's
 * `Retry-After: 60`); with at most two waits, honoring it adds at most two
 * minutes to a download that would otherwise fail outright. A longer hint
 * fails fast and names the wait so the user can retry when it would work.
 */
export const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Parse a response's `Retry-After` header into a wait in milliseconds,
 * measured from `nowMs`. Returns `undefined` when the status does not carry
 * an honored hint, the header is absent, or the value is malformed (the
 * caller then falls back to the fixed retry policy). A date in the past
 * yields `0`, never a negative wait. Absurd values are clamped to
 * `Number.MAX_SAFE_INTEGER` so the carried wait stays a finite, serializable
 * number while still reading as "far longer than Lando will wait".
 */
export const retryAfterMsFor = (
  status: number | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): number | undefined => {
  if (status !== 429 && status !== 503) return undefined;
  const value = headers?.["retry-after"];
  if (value === undefined) return undefined;
  const parsed = Headers.parseRetryAfter(value);
  if (Result.isFailure(parsed)) return undefined;
  const millis = Duration.toMillis(Headers.retryAfterDelay(parsed.success, nowMs));
  if (!Number.isFinite(millis) || millis > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, millis);
};

/** Human wait text for messages and remediation, for example `30 seconds` or `1 hour 1 minute`. */
export const formatRetryAfterWait = (retryAfterMs: number): string => {
  if (retryAfterMs < 1_000) return `${retryAfterMs} millisecond${retryAfterMs === 1 ? "" : "s"}`;
  // Display ceiling only; the structured wait stays exact.
  if (retryAfterMs > 30 * 86_400_000) return "more than 30 days";
  const units: ReadonlyArray<readonly [number, string]> = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1_000, "second"],
  ];
  const parts: string[] = [];
  let remaining = retryAfterMs;
  for (const [unitMs, name] of units) {
    const count = Math.floor(remaining / unitMs);
    if (count === 0) continue;
    remaining -= count * unitMs;
    parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
  }
  if (remaining > 0) parts.push(`${remaining} millisecond${remaining === 1 ? "" : "s"}`);
  return parts.join(" ");
};
