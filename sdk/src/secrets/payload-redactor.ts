import { redactedInspection } from "./inspection.ts";
import {
  LiteralMatcher,
  type TieredRedactionValues,
  isRedactionTokenBoundaryUnit,
} from "./literal-matcher.ts";
import { REDACTED, isUsableExactRedactionValue } from "./redactor.ts";

/** Bytes committed by {@link PayloadRedactor.expire}. */
export interface PayloadExpiry {
  /** Masked bytes to emit now; empty when nothing was uncovered. */
  readonly bytes: Uint8Array;
  /** True when the newly committed region contained a line terminator. */
  readonly heldNewline: boolean;
}

/** Value-only byte redaction. Each instance owns one ordered payload stream. */
export interface PayloadRedactor {
  readonly write: (chunk: Uint8Array) => Uint8Array;
  readonly flush: () => Uint8Array;
  /** True while bytes are withheld as a possible prefix of a registered value. */
  readonly holdsPending: () => boolean;
  /** Bytes retained as that possible prefix, for sink accounting. */
  readonly retainedBytes: () => number;
  /**
   * Monotonic count of sentinels this stream has emitted. A caller that retains
   * output compares two readings to learn that the value layer rewrote bytes,
   * which framing and the pattern layer alone cannot report.
   */
  readonly redactions: () => number;
  /**
   * Commit the withheld prefix as masked, for a live surface whose clock ran
   * out. Emits one sentinel for the uncovered region and covers the whole
   * pending region while keeping the matcher state, so a continuation that
   * completes the value stays masked and a divergent continuation flows.
   * Never releases a possible registered-value prefix raw.
   */
  readonly expire: () => PayloadExpiry;
  /**
   * Text from another surface appears before the next byte, so a whole-token
   * value may start there whatever the previous byte was. Held bytes stay held
   * and substring matching continues across.
   */
  readonly boundary: () => void;
}

/**
 * Read the live value set before every write. The getter should return the same
 * iterable until its generation changes. Registrations apply prospectively,
 * including to the held tail, but cannot retract bytes already delivered.
 * Retained input is at most the longest value, never a chunk.
 * The optional span observer reports the absolute source byte offset and
 * emitted byte count for copied spans and replacement sentinels, in output
 * order. It carries no payload bytes and does not run for a suppressed tail.
 */
export const createPayloadRedactor = (
  getValues: () => Iterable<string> | TieredRedactionValues,
  onOutputSpan?: (sourceOffset: number, outputBytes: number, copied: boolean) => void,
): PayloadRedactor => {
  const encoder = new TextEncoder();
  const replacement = encoder.encode(REDACTED);
  let previous: Iterable<string> | TieredRedactionValues | undefined;
  let matcher = new LiteralMatcher([]);
  let pending: Uint8Array = new Uint8Array(0);
  // End of the union whose sentinel was already emitted, relative to pending.
  let coveredUntil = 0;
  let previousByte: number | undefined;
  // Input offsets, relative to pending, at which text from another surface intervened.
  let boundaries: number[] = [];
  let redactions = 0;
  let inputOffset = 0;

  const expire = (): PayloadExpiry => {
    if (pending.length <= coveredUntil) return { bytes: new Uint8Array(0), heldNewline: false };
    // Only the newly committed region decides whether the framer's partial
    // line can never complete, because an earlier expiry already released it.
    const heldNewline = pending.includes(10, coveredUntil);
    onOutputSpan?.(inputOffset + coveredUntil, replacement.length, false);
    coveredUntil = pending.length;
    redactions += 1;
    return { bytes: replacement, heldNewline };
  };

  const redact = (chunk: Uint8Array, final: boolean): Uint8Array => {
    const values = getValues();
    if (values !== previous) {
      const tiers = "substring" in values ? values : { substring: values, wholeToken: [] };
      const encode = (entries: Iterable<string>) => Array.from(entries, (value) => encoder.encode(value));
      matcher = new LiteralMatcher(
        encode(tiers.substring),
        encode([...tiers.wholeToken].filter(isUsableExactRedactionValue)),
      );
      previous = values;
    }
    if (matcher.empty && pending.length === 0) {
      if (chunk.length > 0) {
        previousByte = chunk[chunk.length - 1];
        if (boundaries.length > 0) boundaries = [];
      }
      onOutputSpan?.(inputOffset, chunk.length, true);
      inputOffset += chunk.length;
      return chunk;
    }
    const input = pending.length === 0 ? chunk : new Uint8Array(pending.length + chunk.length);
    if (pending.length > 0) {
      input.set(pending);
      input.set(chunk, pending.length);
    }
    pending = new Uint8Array(0);
    const pieces: Uint8Array[] = [];
    let start = coveredUntil;
    let index = 0;
    for (; index < input.length; index += 1) {
      if (!matcher.canStart(input[index])) continue;
      const match = matcher.matchAt(input, index, {
        final,
        leftBoundary:
          (boundaries.length > 0 && boundaries.includes(index)) ||
          isRedactionTokenBoundaryUnit(index === 0 ? previousByte : input[index - 1]),
      });
      if (!final && match.partial) {
        // Covered bytes must remain raw here: an overlapping occurrence may
        // start inside them and extend the union in a subsequent chunk.
        // Copy through the constructor: a caller's Buffer slices to a view it may reuse.
        pending = new Uint8Array(input.subarray(index));
        break;
      }
      if (match.end > index) {
        if (index >= coveredUntil) {
          pieces.push(input.subarray(start, index), replacement);
          onOutputSpan?.(inputOffset + start, index - start, true);
          onOutputSpan?.(inputOffset + index, replacement.length, false);
          redactions += 1;
        }
        coveredUntil = Math.max(coveredUntil, match.end);
        start = coveredUntil;
      }
    }
    const tail = input.subarray(start, index);
    onOutputSpan?.(inputOffset + start, tail.length, true);
    inputOffset += index;
    if (index > 0) previousByte = input[index - 1];
    if (boundaries.length > 0) {
      boundaries = boundaries.filter((offset) => offset >= index).map((offset) => offset - index);
    }
    coveredUntil = Math.max(0, coveredUntil - index);
    if (pieces.length === 0) return tail;
    pieces.push(tail);
    const output = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
    let offset = 0;
    for (const piece of pieces) {
      output.set(piece, offset);
      offset += piece.length;
    }
    return output;
  };
  return {
    ...redactedInspection,
    write: (chunk) => redact(chunk, false),
    flush: () => redact(new Uint8Array(0), true),
    holdsPending: () => pending.length > coveredUntil,
    retainedBytes: () => pending.length,
    redactions: () => redactions,
    expire,
    boundary: () => {
      if (boundaries.at(-1) !== pending.length) boundaries.push(pending.length);
    },
  };
};
