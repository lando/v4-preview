import { Result, Schema } from "effect";

export const ProbeIntervalSeconds = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
export const ProbeTimeoutSeconds = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0));
export const ProbeRetries = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

const NANOSECONDS_PER_SECOND = 1_000_000_000;
/** Container engines read a native healthcheck duration of 0 as "inherit" and refuse other values below 1 ms. */
export const MINIMUM_NATIVE_HEALTHCHECK_DURATION_NS = 1_000_000;

/**
 * Integer nanoseconds a container engine receives for a native healthcheck duration in seconds.
 * The value is rounded first, so a duration that rounds up to 1 ms is accepted. Fails with
 * `below-minimum` for a positive duration under 1 ms, which an engine would read as 0 or refuse,
 * and `out-of-range` for one that is negative or past the safe-integer nanosecond range.
 * Readiness is paced by Lando's own runner and does not use this rule.
 */
export const nativeHealthcheckDurationNs = (
  seconds: number,
): Result.Result<number, "below-minimum" | "out-of-range"> => {
  const nanoseconds = Math.round(seconds * NANOSECONDS_PER_SECOND);
  if (!Number.isSafeInteger(nanoseconds) || nanoseconds < 0) return Result.fail("out-of-range");
  if (seconds > 0 && nanoseconds < MINIMUM_NATIVE_HEALTHCHECK_DURATION_NS)
    return Result.fail("below-minimum");
  return Result.succeed(nanoseconds);
};
