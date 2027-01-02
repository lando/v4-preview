import { type TimedPayloadExpiryScheduler, createTimedPayload } from "@lando/redaction/timed-payload";
import type { TieredRedactionValues } from "@lando/sdk/secrets";

export type HostShellOutputChannel = "stdout" | "stderr";

const CAPTURE_LIMIT = 65_536;

interface Capture {
  readonly chunks: Uint8Array[];
  remaining: number;
}

export interface HostShellOutput {
  readonly write: (channel: HostShellOutputChannel, chunk: Uint8Array) => void;
  /**
   * Release the held tail and end this line's output. Terminal: a write
   * after `flush` throws, and a second `flush` is a no-op once the first
   * succeeded (it may be retried after a throwing delivery).
   */
  readonly flush: () => void;
  readonly lastEmittedByte: () => number | undefined;
  readonly capturedText: (channel: HostShellOutputChannel) => string;
}

/**
 * Schedule `callback` after `delayMillis`; returns its cancellation. The
 * default is a plain timer because the REPL drives this output from
 * promises, outside an Effect scope a clock-driven fiber could live in.
 */
export type HostShellExpiryScheduler = TimedPayloadExpiryScheduler;

/** The terminal shows both streams together, so one payload stream matches across them. */
export const createHostShellOutput = (options: {
  readonly getValues: () => Iterable<string> | TieredRedactionValues;
  readonly emit: (channel: HostShellOutputChannel, bytes: Uint8Array) => void;
  /** Caller clock and timer, injectable so tests drive expiry deterministically. */
  readonly now?: () => number;
  readonly scheduleExpiry?: HostShellExpiryScheduler;
}): HostShellOutput => {
  const captures: Record<HostShellOutputChannel, Capture> = {
    stdout: { chunks: [], remaining: CAPTURE_LIMIT },
    stderr: { chunks: [], remaining: CAPTURE_LIMIT },
  };
  let lastByte: number | undefined;

  // Expiry emits through the same path as a write, so capture and
  // last-byte accounting stay correct for a prompt released while the
  // command waits for input. Accounting runs after a successful emit, so
  // a retry after a throwing delivery never double-counts.
  const payload = createTimedPayload<HostShellOutputChannel>({
    getValues: options.getValues,
    emit: (channel, bytes) => {
      options.emit(channel, bytes);
      const capture = captures[channel];
      if (capture.remaining > 0) {
        const kept = bytes.subarray(0, capture.remaining);
        capture.chunks.push(kept);
        capture.remaining -= kept.length;
      }
      lastByte = bytes[bytes.length - 1];
    },
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.scheduleExpiry === undefined ? {} : { scheduleExpiry: options.scheduleExpiry }),
  });

  return {
    write: (channel, chunk) => payload.write(channel, chunk),
    flush: () => payload.flush(),
    lastEmittedByte: () => lastByte,
    capturedText: (channel) => Buffer.concat(captures[channel].chunks).toString("utf8"),
  };
};
