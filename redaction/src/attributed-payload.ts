/**
 * One value-only payload stream fed by several sources in observed order, such
 * as the stdout and stderr a terminal shows together, or the string and byte
 * writes of one channel. Matching runs over the merged stream, so a registered
 * value split between sources stays masked. Every released byte goes back to the
 * source that wrote it, and each sentinel to the source where its match began.
 *
 * A live surface supplies a caller-owned clock (`timeBound`), as the line
 * hold does: a held possible-value prefix then has a deadline, and `expire`
 * commits it once the deadline passes so a quiet producer (a prompt waiting
 * for input, a progress line) is never left truncated. A short prefix is
 * released as written; a longer one fails closed. See
 * {@link LIVE_PAYLOAD_RAW_PREFIX_BYTES}.
 */
import { REDACTED, type TieredRedactionValues, createPayloadRedactor } from "@lando/sdk/secrets";
import { LIVE_LINE_HOLD_MILLIS, type LineStreamTimeBound } from "./line-hold.ts";

export type { LineStreamTimeBound };

/** How long a live payload surface may hold a possible value prefix. */
export const LIVE_PAYLOAD_HOLD_MILLIS = LIVE_LINE_HOLD_MILLIS;

/**
 * Longest held prefix `expire` releases as written instead of masking.
 *
 * Four bytes covers the prompt and progress endings this exists for (a line
 * ending in the first character of an encoded token, a short word fragment
 * that starts a registered value) while bounding what a genuine value
 * split across a quiet period can disclose to its first four bytes, with
 * the rest still masked when it completes. A prefix that matches a
 * registered value for five bytes or more is strong enough evidence of the
 * value itself to fail closed, and a complete registered value inside the
 * prefix is never released raw at any length.
 */
export const LIVE_PAYLOAD_RAW_PREFIX_BYTES = 4;

/**
 * Fewest bytes of every candidate value that must remain undisclosed for a
 * raw release, so a short value split near its end fails closed and raw
 * release never shows more than half of any candidate.
 */
export const LIVE_PAYLOAD_RAW_MIN_REMAINING_BYTES = 4;

export interface AttributedPayloadOptions {
  /** Caller-owned clock; without it nothing expires and `deadline` is always undefined. */
  readonly timeBound?: LineStreamTimeBound;
}

export interface AttributedPayloadWriteOptions {
  /**
   * When the bytes in this write first arrived, if an earlier layer already
   * held them. A hold they open measures its deadline from here instead of
   * from this write, so layered masking cannot stack a second full window.
   */
  readonly heldSince?: number;
}

export interface AttributedPayload<Source> {
  readonly write: (source: Source, chunk: Uint8Array, options?: AttributedPayloadWriteOptions) => void;
  /** Release the held tail; call once the sources are done. */
  readonly flush: () => void;
  /**
   * Text from another surface comes next: a held possible value prefix is
   * committed as masked, a value that continues past it stays masked, and a
   * whole-token value may start right after it. Nothing held is released raw.
   */
  readonly barrier: () => void;
  /** Deadline of the current hold, or `undefined` when nothing is held. */
  readonly deadline: () => number | undefined;
  /**
   * Commit a hold whose deadline has passed: a prefix of at most
   * {@link LIVE_PAYLOAD_RAW_PREFIX_BYTES} bytes is released as written, a
   * longer one is masked, and the matcher state is kept either way. A no-op
   * before the deadline and without a `timeBound`.
   */
  readonly expire: () => void;
}

interface Segment<Source> {
  readonly source: Source;
  readonly start: number;
  readonly bytes: Uint8Array;
  /** False while `bytes` is still the caller's chunk, which the caller may reuse. */
  readonly owned: boolean;
  /** When these bytes first arrived, for a downstream layer's hold deadline. */
  readonly since: number | undefined;
}

interface OutputSpan {
  readonly offset: number;
  readonly length: number;
  readonly copied: boolean;
}

const replacement = new TextEncoder().encode(REDACTED);

// A Buffer is a Uint8Array whose slice() is a view, so copy through the constructor.
const copy = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes);

/**
 * `emit` receives each released run in output order, with the time its bytes
 * first arrived when the caller clock knows it. Its bytes are an owned copy:
 * no view of the input, whose backing buffer can still hold masked bytes.
 */
export const createAttributedPayload = <Source>(
  getValues: () => Iterable<string> | TieredRedactionValues,
  emit: (source: Source, bytes: Uint8Array, heldSince?: number) => void,
  options: AttributedPayloadOptions = {},
): AttributedPayload<Source> => {
  const timeBound = options.timeBound;
  // Input not yet released, in source order; retired once the redactor no longer retains it.
  const segments: Segment<Source>[] = [];
  const spans: OutputSpan[] = [];
  let totalInput = 0;
  // Start of the current hold on the caller clock; set by the write that
  // opened it and never reset by writes that only extend it, so a producer
  // trickling a possible prefix cannot hold output past the deadline.
  let holdStart: number | undefined;
  let heldOffset = 0;
  // An expiry committed the hold; the next uncovered bytes start a new one
  // measured from their own arrival, not from the bytes already committed.
  let holdCommitted = false;

  const payload = createPayloadRedactor(getValues, (offset, length, copied) => {
    if (length > 0) spans.push({ offset, length, copied });
  });

  const segmentAt = (offset: number): Segment<Source> => {
    const segment = segments.find(
      (entry) => offset >= entry.start && offset < entry.start + entry.bytes.length,
    );
    if (segment === undefined) throw new RangeError(`No payload source at byte ${offset}.`);
    return segment;
  };

  // Released runs not yet delivered. A throwing `emit` leaves its run at
  // the head and the rest queued, so the next drain retries delivery
  // instead of duplicating runs already delivered or dropping the tail.
  const pendingEmits: Array<{
    readonly source: Source;
    readonly bytes: Uint8Array;
    readonly since: number | undefined;
  }> = [];

  const drain = (): void => {
    let segmentIndex = 0;
    for (const span of spans) {
      if (!span.copied) {
        const segment = segmentAt(span.offset);
        pendingEmits.push({ source: segment.source, bytes: copy(replacement), since: segment.since });
        continue;
      }
      const end = span.offset + span.length;
      for (let segment = segments[segmentIndex]; segment !== undefined; segment = segments[++segmentIndex]) {
        const segmentEnd = segment.start + segment.bytes.length;
        if (segmentEnd <= span.offset) continue;
        if (segment.start >= end) break;
        const from = Math.max(span.offset, segment.start) - segment.start;
        pendingEmits.push({
          source: segment.source,
          bytes: copy(segment.bytes.subarray(from, Math.min(end, segmentEnd) - segment.start)),
          since: segment.since,
        });
        if (segmentEnd >= end) break;
      }
    }
    spans.length = 0;
    while (pendingEmits.length > 0) {
      const next = pendingEmits[0];
      if (next === undefined) break;
      emit(next.source, next.bytes, next.since);
      pendingEmits.shift();
    }
  };

  const retire = (): void => {
    const consumed = totalInput - payload.retainedBytes();
    const released = segments.findIndex((segment) => segment.start + segment.bytes.length > consumed);
    segments.splice(0, released < 0 ? segments.length : released);
    // What remains is the held tail, at most the longest value: keep a private copy of it.
    for (const [index, segment] of segments.entries()) {
      const from = Math.max(0, consumed - segment.start);
      if (segment.owned && from === 0) continue;
      segments[index] = {
        source: segment.source,
        start: segment.start + from,
        bytes: copy(segment.bytes.subarray(from)),
        owned: true,
        since: segment.since,
      };
    }
  };

  const deadline = (): number | undefined =>
    holdStart === undefined || timeBound === undefined ? undefined : holdStart + timeBound.maxHeldMillis;

  return {
    write: (source, chunk, writeOptions) => {
      if (chunk.length === 0) return;
      const since = writeOptions?.heldSince ?? timeBound?.now();
      segments.push({ source, start: totalInput, bytes: chunk, owned: false, since });
      totalInput += chunk.length;
      payload.write(chunk);
      try {
        drain();
      } finally {
        // Even when delivery throws, the hold state settles so the caller
        // can arm its timer for the tail still withheld.
        retire();
        if (!payload.holdsPending()) {
          holdStart = undefined;
          holdCommitted = false;
        } else {
          const offset = totalInput - payload.retainedBytes();
          if (holdStart === undefined || holdCommitted || offset > heldOffset) {
            // A new hold, or a new tail after the old one resolved in this
            // write: it measures from when its first byte arrived. Bytes
            // extending a committed hold measure from this write instead.
            holdStart = holdCommitted ? since : (segmentAt(offset).since ?? since);
          }
          heldOffset = offset;
          holdCommitted = false;
        }
      }
    },
    flush: () => {
      payload.flush();
      drain();
      retire();
      holdStart = undefined;
      holdCommitted = false;
    },
    barrier: () => {
      payload.expire();
      payload.boundary();
      drain();
      retire();
      holdStart = undefined;
      holdCommitted = true;
    },
    deadline,
    expire: () => {
      const due = deadline();
      if (due === undefined || timeBound === undefined || timeBound.now() < due) return;
      payload.expire({
        rawPrefixUpToBytes: LIVE_PAYLOAD_RAW_PREFIX_BYTES,
        rawPrefixMinRemainingBytes: LIVE_PAYLOAD_RAW_MIN_REMAINING_BYTES,
      });
      drain();
      retire();
      holdStart = undefined;
      holdCommitted = true;
    },
  };
};
