import { redactedInspection } from "./inspection.ts";
import {
  LiteralMatcher,
  type TieredRedactionValues,
  isRedactionTokenBoundaryUnit,
} from "./literal-matcher.ts";
import { REDACTED, isUsableExactRedactionValue } from "./redactor.ts";

/** Bytes committed by {@link PayloadRedactor.expire}. */
export interface PayloadExpiry {
  /** Bytes to emit now; empty when nothing was uncovered. */
  readonly bytes: Uint8Array;
  /** True when the newly committed region contained a line terminator. */
  readonly heldNewline: boolean;
}

/** How a live surface commits a held possible-value prefix. */
export interface PayloadExpireOptions {
  /**
   * Release a held prefix of at most this many bytes as written instead of
   * masking it, subject to {@link rawPrefixMinRemainingBytes} and to
   * nothing in it already being a complete registered value. A short tail
   * is far more likely to be the end of a prompt or progress line that
   * happens to start a registered value (one character, say, when a line
   * ends in the first character of an encoded token) than the start of the
   * value itself, and masking it both garbles the line and can stall a
   * program waiting for input behind a prompt nobody can read. Longer
   * prefixes, and any prefix once part of it was already committed, still
   * fail closed. The matcher state is retained either way, so a value that
   * completes later is masked from the completion on; bytes released as
   * written stay released. Defaults to 0: never release raw. Only a human
   * interactive surface should pass this; a machine or captured surface
   * expires masked or not at all.
   */
  readonly rawPrefixUpToBytes?: number;
  /**
   * Raw release additionally requires at least this many bytes of every
   * candidate value the prefix could begin to remain undisclosed, and the
   * disclosed part to be at most half of that candidate. A one-byte prompt
   * tail therefore still releases for a value of five bytes or more, while
   * a short value split near its end fails closed instead of disclosing
   * most of itself. Defaults to 4 whenever a raw allowance is given.
   */
  readonly rawPrefixMinRemainingBytes?: number;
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
   * Commit the withheld prefix, for a live surface whose clock ran out.
   * Covers the whole pending region while keeping the matcher state, so a
   * continuation that completes the value stays masked and a divergent
   * continuation flows. By default the uncovered region is committed as one
   * sentinel; `rawPrefixUpToBytes` releases a short enough prefix as written
   * instead (see {@link PayloadExpireOptions}), and the sentinel then
   * follows the released bytes if the value does complete.
   */
  readonly expire: (options?: PayloadExpireOptions) => PayloadExpiry;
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
  // True while the covered region went out as written under a raw-prefix
  // expiry and no sentinel has followed it yet.
  let coveredWasRaw = false;
  let previousByte: number | undefined;
  // Input offsets, relative to pending, at which text from another surface intervened.
  let boundaries: number[] = [];
  let redactions = 0;
  let inputOffset = 0;

  const refreshMatcher = (): void => {
    const values = getValues();
    if (values === previous) return;
    const tiers = "substring" in values ? values : { substring: values, wholeToken: [] };
    const encode = (entries: Iterable<string>) => Array.from(entries, (value) => encoder.encode(value));
    matcher = new LiteralMatcher(
      encode(tiers.substring),
      encode([...tiers.wholeToken].filter(isUsableExactRedactionValue)),
    );
    previous = values;
  };

  // The left boundary at a position inside the held prefix: a boundary
  // marker from another surface counts wherever it fell, exactly as in
  // `redact`, not only at the start of the prefix.
  const leftBoundaryAt = (index: number): boolean =>
    boundaries.includes(index) ||
    isRedactionTokenBoundaryUnit(index === 0 ? previousByte : pending[index - 1]);

  // A complete registered value anywhere in the held prefix must never go
  // out raw, however short the prefix is: a short value can be complete
  // inside it while a longer one is still only a possible prefix. The end
  // of the prefix counts as a token boundary, so a whole-token value ending
  // exactly there also blocks a raw release.
  const containsCompleteValue = (): boolean => {
    for (let index = 0; index < pending.length; index += 1) {
      if (!matcher.canStart(pending[index])) continue;
      if (matcher.matchAt(pending, index, { final: true, leftBoundary: leftBoundaryAt(index) }).end > index)
        return true;
    }
    return false;
  };

  // Every candidate the prefix could begin keeps enough of itself
  // undisclosed: at least `minRemaining` bytes, and at least as many as the
  // prefix would disclose of it, so raw release never shows more than half
  // of any candidate.
  const keepsEnoughUndisclosed = (minRemaining: number): boolean => {
    for (let index = 0; index < pending.length; index += 1) {
      if (!matcher.canStart(pending[index])) continue;
      const remaining = matcher.shortestRemaining(pending, index, leftBoundaryAt(index));
      if (remaining === undefined) continue;
      const disclosed = pending.length - index;
      if (remaining < minRemaining || disclosed > remaining) return false;
    }
    return true;
  };

  const expire = (options?: PayloadExpireOptions): PayloadExpiry => {
    if (pending.length <= coveredUntil) return { bytes: new Uint8Array(0), heldNewline: false };
    // Only the newly committed region decides whether the framer's partial
    // line can never complete, because an earlier expiry already released it.
    const heldNewline = pending.includes(10, coveredUntil);
    const rawLimit = options?.rawPrefixUpToBytes;
    const minRemaining = options?.rawPrefixMinRemainingBytes ?? 4;
    // Registrations since the last write apply to the held tail, so the
    // complete-value check runs against the current value set.
    if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0) refreshMatcher();
    if (
      coveredUntil === 0 &&
      rawLimit !== undefined &&
      Number.isFinite(rawLimit) &&
      pending.length <= Math.floor(rawLimit) &&
      Number.isFinite(minRemaining) &&
      !containsCompleteValue() &&
      keepsEnoughUndisclosed(Math.max(0, Math.floor(minRemaining)))
    ) {
      const bytes = new Uint8Array(pending);
      onOutputSpan?.(inputOffset, bytes.length, true);
      coveredUntil = pending.length;
      coveredWasRaw = true;
      return { bytes, heldNewline };
    }
    onOutputSpan?.(inputOffset + coveredUntil, replacement.length, false);
    coveredUntil = pending.length;
    coveredWasRaw = false;
    redactions += 1;
    return { bytes: replacement, heldNewline };
  };

  const redact = (chunk: Uint8Array, final: boolean): Uint8Array => {
    refreshMatcher();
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
        } else if (coveredWasRaw && match.end > coveredUntil) {
          // The value completed past a prefix already released as written:
          // the sentinel follows those bytes, and the rest stays masked.
          pieces.push(replacement);
          onOutputSpan?.(inputOffset + index, replacement.length, false);
          redactions += 1;
          coveredWasRaw = false;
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
    if (coveredUntil === 0) coveredWasRaw = false;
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
