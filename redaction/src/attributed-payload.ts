/**
 * One value-only payload stream fed by several sources in observed order, such
 * as the stdout and stderr a terminal shows together, or the string and byte
 * writes of one channel. Matching runs over the merged stream, so a registered
 * value split between sources stays masked. Every released byte goes back to the
 * source that wrote it, and each sentinel to the source where its match began.
 */
import { REDACTED, type TieredRedactionValues, createPayloadRedactor } from "@lando/sdk/secrets";

export interface AttributedPayload<Source> {
  readonly write: (source: Source, chunk: Uint8Array) => void;
  /** Release the held tail; call once the sources are done. */
  readonly flush: () => void;
  /**
   * Text from another surface comes next: a held possible value prefix is
   * committed as masked, a value that continues past it stays masked, and a
   * whole-token value may start right after it. Nothing held is released raw.
   */
  readonly barrier: () => void;
}

interface Segment<Source> {
  readonly source: Source;
  readonly start: number;
  readonly bytes: Uint8Array;
  /** False while `bytes` is still the caller's chunk, which the caller may reuse. */
  readonly owned: boolean;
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
 * `emit` receives each released run in output order. Its bytes are an owned
 * copy: no view of the input, whose backing buffer can still hold masked bytes.
 */
export const createAttributedPayload = <Source>(
  getValues: () => Iterable<string> | TieredRedactionValues,
  emit: (source: Source, bytes: Uint8Array) => void,
): AttributedPayload<Source> => {
  // Input not yet released, in source order; retired once the redactor no longer retains it.
  const segments: Segment<Source>[] = [];
  const spans: OutputSpan[] = [];
  let totalInput = 0;

  const payload = createPayloadRedactor(getValues, (offset, length, copied) => {
    if (length > 0) spans.push({ offset, length, copied });
  });

  const sourceAt = (offset: number): Source => {
    const segment = segments.find(
      (entry) => offset >= entry.start && offset < entry.start + entry.bytes.length,
    );
    if (segment === undefined) throw new RangeError(`No payload source at byte ${offset}.`);
    return segment.source;
  };

  const drain = (): void => {
    let segmentIndex = 0;
    for (const span of spans) {
      if (!span.copied) {
        emit(sourceAt(span.offset), copy(replacement));
        continue;
      }
      const end = span.offset + span.length;
      for (let segment = segments[segmentIndex]; segment !== undefined; segment = segments[++segmentIndex]) {
        const segmentEnd = segment.start + segment.bytes.length;
        if (segmentEnd <= span.offset) continue;
        if (segment.start >= end) break;
        const from = Math.max(span.offset, segment.start) - segment.start;
        emit(segment.source, copy(segment.bytes.subarray(from, Math.min(end, segmentEnd) - segment.start)));
        if (segmentEnd >= end) break;
      }
    }
    spans.length = 0;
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
      };
    }
  };

  return {
    write: (source, chunk) => {
      if (chunk.length === 0) return;
      segments.push({ source, start: totalInput, bytes: chunk, owned: false });
      totalInput += chunk.length;
      payload.write(chunk);
      drain();
      retire();
    },
    flush: () => {
      payload.flush();
      drain();
      retire();
    },
    barrier: () => {
      payload.expire();
      payload.boundary();
      drain();
      retire();
    },
  };
};
