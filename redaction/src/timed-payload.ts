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
  /** Deadline of the current hold, or `undefined` when nothing is held. */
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
  let finished = false;
  let flushed = false;

  const payload = createAttributedPayload<Source>(options.getValues, options.emit, {
    timeBound: { maxHeldMillis: LIVE_PAYLOAD_HOLD_MILLIS, now },
  });

  // Keep one timer for the current hold deadline. `retryDelayMillis`
  // postpones a deadline already past after a failed tick, so a delivery
  // that keeps throwing retries once per hold window, never in a spin.
  const reschedule = (retryDelayMillis?: number): void => {
    const deadline = finished ? undefined : payload.deadline();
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
      reschedule();
      payload.flush();
      flushed = true;
    },
    deadline: () => payload.deadline(),
  };
};
