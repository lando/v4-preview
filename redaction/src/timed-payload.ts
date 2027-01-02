/**
 * One human interactive payload stream with a bounded hold.
 *
 * Wraps {@link createAttributedPayload} with the timer a live surface
 * needs: a held possible-value prefix expires at its deadline (a short
 * prefix as written, anything else masked) even when no further output
 * arrives, so a prompt waiting for input is never left truncated. The
 * scheduler is injectable; the default is a plain unref'd timer because
 * the shells that drive this run from promises, outside an Effect scope a
 * clock-driven fiber could live in.
 *
 * `flush` is terminal: it releases the held tail, cancels the timer, and
 * no write may follow. It is idempotent once it succeeds and may be
 * retried after a throwing delivery. A throwing `emit` never leaves a
 * hold timerless: writes and expiry reschedule in a finally, and a failed
 * expiry tick retries after one hold window instead of spinning.
 *
 * An `emit` that only queues bytes for a later asynchronous write must
 * report a refused write through `deliveryFailed`: the expiry tick that
 * queued the bytes cannot see that failure, so without the report the
 * released prompt tail would sit in the caller's queue for the whole
 * quiet wait. The report rearms one tick after a hold window; the
 * caller's scheduler drains its queue after that tick, as after any tick.
 */
import type { TieredRedactionValues } from "@lando/sdk/secrets";
import { LIVE_PAYLOAD_HOLD_MILLIS, createAttributedPayload } from "./attributed-payload.ts";

/** Schedule `callback` after `delayMillis`; returns its cancellation. */
export type TimedPayloadExpiryScheduler = (delayMillis: number, callback: () => void) => () => void;

const scheduleWithTimer: TimedPayloadExpiryScheduler = (delayMillis, callback) => {
  const timer = setTimeout(callback, delayMillis);
  // A held prompt must not keep the process alive on its own; the command
  // waiting for input is what keeps it running, and flush cancels this.
  timer.unref?.();
  return () => clearTimeout(timer);
};

export interface TimedPayload<Source> {
  readonly write: (source: Source, chunk: Uint8Array) => void;
  /** Release the held tail and end the stream. Terminal; see module docs. */
  readonly flush: () => void;
  /**
   * Report that bytes `emit` queued were refused by the caller's later
   * write. Rearms one expiry tick after a hold window so the caller's
   * post-tick drain retries delivery; report again if that drain is
   * refused too. A no-op once flushed, whose failure surfaces directly.
   */
  readonly deliveryFailed: () => void;
  /** Earliest hold or redelivery deadline, or `undefined` when idle. */
  readonly deadline: () => number | undefined;
}

export const createTimedPayload = <Source>(options: {
  readonly getValues: () => Iterable<string> | TieredRedactionValues;
  readonly emit: (source: Source, bytes: Uint8Array) => void;
  /** Caller clock and timer, injectable so tests drive expiry deterministically. */
  readonly now?: () => number;
  readonly scheduleExpiry?: TimedPayloadExpiryScheduler;
}): TimedPayload<Source> => {
  const now = options.now ?? Date.now;
  const scheduleExpiry = options.scheduleExpiry ?? scheduleWithTimer;
  let cancelExpiry: (() => void) | undefined;
  let scheduledDeadline: number | undefined;
  // When queued-but-refused bytes may be drained again; see module docs.
  let deliveryRetryAt: number | undefined;
  let finished = false;
  let flushed = false;

  const payload = createAttributedPayload<Source>(options.getValues, options.emit, {
    timeBound: { maxHeldMillis: LIVE_PAYLOAD_HOLD_MILLIS, now },
  });

  const earliestDeadline = (): number | undefined => {
    const payloadDeadline = payload.deadline();
    if (payloadDeadline === undefined) return deliveryRetryAt;
    return deliveryRetryAt === undefined ? payloadDeadline : Math.min(payloadDeadline, deliveryRetryAt);
  };

  // Keep one timer for the earliest deadline. `retryDelayMillis`
  // postpones a deadline already past after a failed tick, so a delivery
  // that keeps throwing retries once per hold window, never in a spin.
  const reschedule = (retryDelayMillis?: number): void => {
    const deadline = finished ? undefined : earliestDeadline();
    if (deadline === scheduledDeadline && retryDelayMillis === undefined) return;
    cancelExpiry?.();
    cancelExpiry = undefined;
    scheduledDeadline = deadline;
    if (deadline === undefined) return;
    const delay =
      retryDelayMillis !== undefined && deadline <= now() ? retryDelayMillis : Math.max(0, deadline - now());
    cancelExpiry = scheduleExpiry(delay, () => {
      cancelExpiry = undefined;
      scheduledDeadline = undefined;
      if (finished) return;
      // This tick is the redelivery chance; a drain refused after it
      // reports through `deliveryFailed` and rearms the next one.
      deliveryRetryAt = undefined;
      let failed = false;
      try {
        payload.expire();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        reschedule(failed ? LIVE_PAYLOAD_HOLD_MILLIS : undefined);
      }
    });
  };

  return {
    write: (source, chunk) => {
      if (finished) throw new Error("Timed payload output is already flushed.");
      try {
        payload.write(source, chunk);
      } finally {
        reschedule();
      }
    },
    flush: () => {
      if (flushed) return;
      finished = true;
      deliveryRetryAt = undefined;
      reschedule();
      payload.flush();
      flushed = true;
    },
    deliveryFailed: () => {
      if (finished) return;
      deliveryRetryAt = now() + LIVE_PAYLOAD_HOLD_MILLIS;
      reschedule();
    },
    deadline: earliestDeadline,
  };
};
