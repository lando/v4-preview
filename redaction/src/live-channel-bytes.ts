/**
 * The live byte channel shapes.
 *
 * A raw channel redacts values only and hands bytes straight through; a held
 * channel chunks at a newline or the piece cap, releases complete lines through
 * the time-bounded line hold, and hands a cut piece or the final tail to the
 * hold's `releaseFragment`, which owns suppression, prefix redaction, and the
 * fail-closed start of the next suppression.
 */
import { REDACTED, createPayloadRedactor } from "@lando/sdk/secrets";
import { type LineStreamRedactor, createLineStreamRedactor } from "./line-hold.ts";
import type { DeliveredChunk, LiveBytesChannel, LiveChannelOptions } from "./live-channel.ts";
import {
  createPayloadExpiryGuard,
  extractPieceContext,
  unwrapUnquotedMemberSentinel,
} from "./payload-expiry-guard.ts";

export const EMPTY = new Uint8Array(0);
export const DEFAULT_MAX_PIECE_BYTES = 65_536;

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left);
  out.set(right, left.byteLength);
  return out;
};

const earliest = (left: number | undefined, right: number | undefined): number | undefined =>
  left === undefined ? right : right === undefined ? left : Math.min(left, right);

const isSchemeByte = (byte: number): boolean =>
  (byte >= 65 && byte <= 90) ||
  (byte >= 97 && byte <= 122) ||
  (byte >= 48 && byte <= 57) ||
  byte === 43 ||
  byte === 45 ||
  byte === 46;

const isUrlAuthorityHardStopByte = (byte: number): boolean =>
  byte <= 32 ||
  byte === 47 || // /
  byte === 63 || // ?
  byte === 35 || // #
  byte === 60 || // <
  byte === 62 || // >
  byte === 123 || // {
  byte === 125; // }

const isQuoteFollowStopByte = (byte: number | undefined): boolean =>
  byte !== undefined &&
  (byte <= 32 ||
    byte === 44 || // ,
    byte === 58 || // :
    byte === 125 || // }
    byte === 93 || // ]
    byte === 41); // )

const isWordByte = (byte: number): boolean =>
  (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || byte === 95;

const isBearerTokenByte = (byte: number): boolean =>
  isWordByte(byte) ||
  byte === 46 || // .
  byte === 126 || // ~
  byte === 43 || // +
  byte === 47 || // /
  byte === 61 || // =
  byte === 45; // -

const BEARER_LOWER = [98, 101, 97, 114, 101, 114] as const;

const isBearerWordBytes = (piece: Uint8Array, at: number): boolean => {
  if (at < 0 || at + 6 > piece.length) return false;
  if (at > 0 && isWordByte(piece[at - 1] ?? 0)) return false;
  for (let offset = 0; offset < 6; offset += 1) {
    const byte = piece[at + offset] ?? 0;
    const lower = byte >= 65 && byte <= 90 ? byte + 32 : byte;
    if (lower !== BEARER_LOWER[offset]) return false;
  }
  return true;
};

const isAsciiHexByte = (byte: number, upper: number): boolean =>
  byte === upper || (upper >= 65 && upper <= 70 && byte === upper + 32);

const isEncodedByte = (piece: Uint8Array, at: number, hi: number, lo: number): boolean =>
  at >= 0 &&
  at + 2 < piece.length &&
  piece[at] === 37 &&
  isAsciiHexByte(piece[at + 1] ?? 0, hi) &&
  isAsciiHexByte(piece[at + 2] ?? 0, lo);

const isEncodedSchemeSep = (piece: Uint8Array, at: number): boolean =>
  isEncodedByte(piece, at, 51, 65) && // %3A
  isEncodedByte(piece, at + 3, 50, 70) && // %2F
  isEncodedByte(piece, at + 6, 50, 70); // %2F

/**
 * If a capped piece ends mid-URL authority (`scheme://user:pass` or encoded
 * `scheme%3A%2F%2F...` with no authority terminator yet, honoring embedded
 * quotes the same way `URL_USERINFO_PATTERN` does) or mid-`Bearer <token>`
 * (including JWT-sized credentials anywhere within the piece cap), return the
 * byte offset where that construct starts so it stays intact for the next piece.
 */
const findSafeCapSplit = (piece: Uint8Array): number => {
  let encodedTerminated = false;
  for (let index = piece.length - 1; index >= 0; index -= 1) {
    const byte = piece[index] ?? 0;
    if (byte === 47) {
      if (index >= 2 && piece[index - 1] === 47 && piece[index - 2] === 58) {
        let schemeStart = index - 2;
        while (schemeStart > 0 && isSchemeByte(piece[schemeStart - 1] ?? 0)) schemeStart -= 1;
        if (schemeStart > 0 && schemeStart < index - 2) return schemeStart;
      }
      break;
    }
    if (byte === 37 && !encodedTerminated) {
      const encodedSep = isEncodedSchemeSep(piece, index)
        ? index
        : isEncodedSchemeSep(piece, index - 3)
          ? index - 3
          : isEncodedSchemeSep(piece, index - 6)
            ? index - 6
            : -1;
      if (encodedSep >= 0) {
        let schemeStart = encodedSep;
        while (schemeStart > 0 && isSchemeByte(piece[schemeStart - 1] ?? 0)) schemeStart -= 1;
        if (schemeStart > 0 && schemeStart < encodedSep) return schemeStart;
        break;
      }
      if (
        isEncodedByte(piece, index, 50, 70) || // %2F
        isEncodedByte(piece, index, 51, 70) || // %3F
        isEncodedByte(piece, index, 50, 51) // %23
      ) {
        encodedTerminated = true;
      }
    }
    if (isUrlAuthorityHardStopByte(byte)) break;
    if (byte === 38) encodedTerminated = true;
    if (byte === 34 || byte === 39) {
      encodedTerminated = true;
      if (isQuoteFollowStopByte(piece[index + 1])) break;
    }
  }
  let tokenStart = piece.length;
  while (tokenStart > 0 && isBearerTokenByte(piece[tokenStart - 1] ?? 0)) tokenStart -= 1;
  if (tokenStart < piece.length) {
    let spaceStart = tokenStart;
    while (spaceStart > 0 && (piece[spaceStart - 1] === 32 || piece[spaceStart - 1] === 9)) spaceStart -= 1;
    const bearerStart = spaceStart - 6;
    if (spaceStart < tokenStart && bearerStart > 0 && isBearerWordBytes(piece, bearerStart)) {
      return bearerStart;
    }
  }
  return piece.length;
};

type UrlAuthorityMode = "raw" | "encoded";

interface OverlongUrlUserinfo {
  readonly authorityStart: number;
  readonly mode: UrlAuthorityMode;
}

const isNonPortTailBytes = (
  piece: Uint8Array,
  authorityStart: number,
  colonAt: number,
  sepLen: number,
): boolean => {
  if (colonAt === authorityStart) return true; // password-only form (`scheme://:password`)
  const afterStart = colonAt + sepLen;
  const afterLen = piece.length - afterStart;
  if (afterLen === 0) return colonAt - authorityStart >= 256;
  if (afterLen > 5) return true;
  for (let cursor = afterStart; cursor < piece.length; cursor += 1) {
    const byte = piece[cursor] ?? 0;
    if (byte < 48 || byte > 57) return true;
  }
  return false;
};

const trailingPercentCarry = (piece: Uint8Array): Uint8Array => {
  if (piece.length >= 1 && piece[piece.length - 1] === 37) return piece.slice(piece.length - 1);
  if (piece.length >= 2 && piece[piece.length - 2] === 37) return piece.slice(piece.length - 2);
  return EMPTY;
};

/**
 * When an entire capped piece starting at byte 0 is a single unterminated raw
 * (`scheme://user:pass...` or `scheme://:pass...`) or percent-encoded
 * (`scheme%3A%2F%2F...`) authority (so `findSafeCapSplit` cannot split before
 * it) and the post-colon tail cannot be a TCP port, return the authority start
 * and mode so the channel fails closed to `scheme://[redacted]` or
 * `scheme%3A%2F%2F[redacted]` before emitting userinfo bytes.
 */
const findOverlongUrlUserinfo = (piece: Uint8Array): OverlongUrlUserinfo | undefined => {
  let index = 0;
  while (index < piece.length && isSchemeByte(piece[index] ?? 0)) index += 1;
  if (index === 0) return undefined;
  if (index + 3 < piece.length && piece[index] === 58 && piece[index + 1] === 47 && piece[index + 2] === 47) {
    const authorityStart = index + 3;
    if (piece[authorityStart] === 91) return undefined; // IPv6 bracketed host
    let colonAt = -1;
    for (let cursor = authorityStart; cursor < piece.length; cursor += 1) {
      const byte = piece[cursor] ?? 0;
      if (isUrlAuthorityHardStopByte(byte)) return undefined;
      if ((byte === 34 || byte === 39) && isQuoteFollowStopByte(piece[cursor + 1])) return undefined;
      if (byte === 58 && colonAt < 0) colonAt = cursor;
    }
    if (colonAt < authorityStart) return undefined;
    return isNonPortTailBytes(piece, authorityStart, colonAt, 1)
      ? { authorityStart, mode: "raw" }
      : undefined;
  }
  if (index + 9 < piece.length && isEncodedSchemeSep(piece, index)) {
    const authorityStart = index + 9;
    if (piece[authorityStart] === 91 || isEncodedByte(piece, authorityStart, 53, 66)) return undefined;
    let colonAt = -1;
    for (let cursor = authorityStart; cursor < piece.length; cursor += 1) {
      const byte = piece[cursor] ?? 0;
      if (isUrlAuthorityHardStopByte(byte) || byte === 38 || byte === 34 || byte === 39) return undefined;
      if (byte === 37) {
        if (
          isEncodedByte(piece, cursor, 50, 70) || // %2F
          isEncodedByte(piece, cursor, 51, 70) || // %3F
          isEncodedByte(piece, cursor, 50, 51) // %23
        ) {
          return undefined;
        }
        if (colonAt < 0 && isEncodedByte(piece, cursor, 51, 65)) colonAt = cursor; // %3A
      }
    }
    if (colonAt < authorityStart) return undefined;
    return isNonPortTailBytes(piece, authorityStart, colonAt, 3)
      ? { authorityStart, mode: "encoded" }
      : undefined;
  }
  return undefined;
};

const stripEmittedPrefix = (text: string, prefix: string): string => {
  if (prefix.length === 0) return text;
  if (text.startsWith(prefix)) return text.slice(prefix.length);
  let common = 0;
  const limit = Math.min(text.length, prefix.length);
  while (common < limit && text.charCodeAt(common) === prefix.charCodeAt(common)) common += 1;
  return text.slice(common);
};

const encoder = new TextEncoder();
const statelessUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const createRawBytesChannel = (options: LiveChannelOptions): Omit<LiveBytesChannel, "queue" | "shift"> => {
  const payload = createPayloadRedactor(options.payloadValues);
  return {
    kind: "bytes",
    feed: (bytes) => payload.write(bytes),
    end: () => payload.flush(),
    expire: () => {},
    deadline: () => undefined,
    retainedBytes: () => payload.retainedBytes(),
  };
};

export const createBytesChannel = (
  options: LiveChannelOptions,
  queue: DeliveredChunk[],
): Omit<LiveBytesChannel, "queue" | "shift"> => {
  if (options.raw === true) return createRawBytesChannel(options);
  const { redactor, payloadValues, timeBound } = options;
  const maxPieceBytes = options.maxPieceBytes ?? DEFAULT_MAX_PIECE_BYTES;
  const payload = createPayloadRedactor(payloadValues);
  const lineHold: LineStreamRedactor = createLineStreamRedactor(
    redactor,
    timeBound === undefined ? {} : { timeBound },
  );
  const expiryGuard = createPayloadExpiryGuard();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let pending: Uint8Array = EMPTY;
  // Remaining leading bytes of `pending` (and any `[redacted]` straddling a cap cut)
  // that belong to pre-expiry or sentinel bytes rather than post-expiry user text.
  let expirySkipBytes = 0;
  // Set after a single URL authority (`scheme://...` or `scheme%3A%2F%2F...`)
  // exceeded `maxPieceBytes` without terminating and failed closed.
  let urlAuthorityMode: UrlAuthorityMode | undefined;
  // 0–2 trailing bytes (`%` or `%x`) carried between pieces while suppressing an
  // overlong encoded URL authority so `%40`/`%2F`/`%3F`/`%23` straddling a cut match.
  let encodedCarry: Uint8Array = EMPTY;
  // Bounded trailing context carried across a piece-cap cut on the same line.
  let pieceContext = "";
  let emittedContext = "";
  // Prefix already emitted for a cut piece whose continuation opened a lineHold block.
  let heldStripPrefix = "";
  // Set by the write that first left the value layer holding a possible prefix,
  // cleared as soon as a later write resolves it.
  let payloadHoldStart: number | undefined;
  // Sticky: once the value layer rewrote bytes this channel's retained capture
  // has lost the original context and must fail closed.
  let valueLayerChanged = false;

  const payloadDeadline = (): number | undefined =>
    payloadHoldStart === undefined || timeBound === undefined
      ? undefined
      : payloadHoldStart + timeBound.maxHeldMillis;
  const refreshPayloadHold = (): void => {
    if (!payload.holdsPending()) {
      payloadHoldStart = undefined;
      return;
    }
    payloadHoldStart ??= timeBound?.now();
  };

  const clearPieceContext = (): void => {
    pieceContext = "";
    emittedContext = "";
  };

  const releaseLines = (lines: readonly string[], changed: boolean): void => {
    for (let index = 0; index < lines.length; index += 1) {
      let line = lines[index] ?? "";
      if (index === 0 && heldStripPrefix.length > 0) {
        line = stripEmittedPrefix(line, heldStripPrefix);
        heldStripPrefix = "";
      }
      queue.push({ chunk: `${line}\n`, changed });
    }
  };

  // Read the value layer's sentinel count around a call, so a rewrite it made is
  // visible to retained capture: framing and the pattern layer cannot see it.
  const trackRedactions = <A>(operation: () => A): A => {
    const before = payload.redactions();
    const result = operation();
    if (payload.redactions() !== before) valueLayerChanged = true;
    return result;
  };

  const consumeSuppressedUrlAuthority = (piece: Uint8Array, isEnd: boolean): Uint8Array => {
    const mode = urlAuthorityMode;
    if (mode === undefined) return piece;
    const combined = mode === "encoded" && encodedCarry.length > 0 ? concatBytes(encodedCarry, piece) : piece;
    encodedCarry = EMPTY;
    let authEnd = combined.length;
    for (let index = 0; index < combined.length; index += 1) {
      const byte = combined[index] ?? 0;
      if (isUrlAuthorityHardStopByte(byte)) {
        authEnd = index;
        break;
      }
      if (mode === "encoded") {
        if (byte === 38 || byte === 34 || byte === 39) {
          authEnd = index;
          break;
        }
        if (
          byte === 37 &&
          (isEncodedByte(combined, index, 50, 70) || // %2F
            isEncodedByte(combined, index, 51, 70) || // %3F
            isEncodedByte(combined, index, 50, 51)) // %23
        ) {
          authEnd = index;
          break;
        }
      } else if ((byte === 34 || byte === 39) && isQuoteFollowStopByte(combined[index + 1])) {
        authEnd = index;
        break;
      }
    }
    if (authEnd === combined.length && !isEnd) {
      if (mode === "encoded") encodedCarry = trailingPercentCarry(combined);
      return EMPTY;
    }
    urlAuthorityMode = undefined;
    let lastAt = -1;
    if (mode === "encoded") {
      for (let index = authEnd - 3; index >= 0; index -= 1) {
        if (isEncodedByte(combined, index, 52, 48)) {
          lastAt = index;
          break;
        }
      }
    } else {
      for (let index = authEnd - 1; index >= 0; index -= 1) {
        if (combined[index] === 64) {
          lastAt = index;
          break;
        }
      }
    }
    return combined.subarray(lastAt >= 0 ? lastAt : authEnd);
  };

  const applyExpiryShadow = (
    piece: Uint8Array,
    complete: boolean,
    heldSince?: number,
    isEnd = false,
  ): boolean => {
    if (!expiryGuard.isActive()) return false;
    const skip = Math.min(expirySkipBytes, piece.length);
    expirySkipBytes -= skip;
    const tailBytes = piece.subarray(skip);
    const rawTailText = statelessUtf8.decode(tailBytes);
    const afterExpiry = complete && rawTailText.endsWith("\n") ? rawTailText.slice(0, -1) : rawTailText;
    expiryGuard.appendAfterExpiry(afterExpiry);
    const override =
      complete || isEnd ? expiryGuard.finishLine(redactor) : expiryGuard.evaluateFragment(redactor);
    if (override === undefined) return false;
    if (lineHold.suppressing()) {
      // Never bypass an active continuation suppression: consume the line or
      // fragment through `lineHold` first so suppressed bytes stay dropped, and
      // fail closed only on any post-closer remainder it releases.
      const text = decoder.decode(piece, { stream: !isEnd });
      clearPieceContext();
      if (complete) {
        const line = text.endsWith("\n") ? text.slice(0, -1) : text;
        const released = lineHold.push(line, heldSince === undefined ? undefined : { heldSince });
        if (released.length > 0) queue.push({ chunk: `${REDACTED}\n`, changed: true });
      } else {
        const safe = lineHold.releaseFragment(text);
        if (safe.length > 0) queue.push({ chunk: REDACTED, changed: true });
      }
      if (!lineHold.suppressing() && override.open !== undefined) {
        lineHold.beginSuppression(override.shadowRedacted, override.open);
      }
      return true;
    }
    decoder.decode(piece, { stream: !isEnd });
    releaseLines(lineHold.flush(), true);
    const safeChunk = stripEmittedPrefix(override.line, emittedContext);
    clearPieceContext();
    queue.push({ chunk: complete ? `${safeChunk}\n` : safeChunk, changed: true });
    if (override.open !== undefined) lineHold.beginSuppression(override.shadowRedacted, override.open);
    return true;
  };

  const releaseFragment = (text: string, isEnd = false): void => {
    releaseLines(lineHold.flush(), true);
    if (lineHold.suppressing()) {
      clearPieceContext();
      const safe = lineHold.releaseFragment(text);
      if (safe.length > 0) queue.push({ chunk: safe, changed: valueLayerChanged || safe !== text });
      return;
    }
    const prevRaw = pieceContext;
    const prevEmitted = emittedContext;
    const combined = `${prevRaw}${text}`;
    // The hold owns what a cut piece means: consume a released value's
    // continuation, prefix-redact the rest, and fail closed into a new
    // suppression when the piece itself opens a construct.
    const safeCombined = lineHold.releaseFragment(combined);
    const safe = stripEmittedPrefix(safeCombined, prevEmitted);
    if (isEnd || lineHold.suppressing()) {
      clearPieceContext();
    } else if (safeCombined === combined) {
      pieceContext = extractPieceContext(combined);
      emittedContext = pieceContext;
    } else {
      // Extract carry-over context from the redacted output so values longer
      // than `MAX_SHADOW_CONTEXT` keep their introducer (`DB_PASSWORD=[redacted]`,
      // `Bearer [redacted]`, `"password": [redacted]`) intact into the next piece.
      emittedContext = extractPieceContext(safeCombined);
      pieceContext = unwrapUnquotedMemberSentinel(combined, emittedContext);
    }
    if (safe.length > 0) queue.push({ chunk: safe, changed: valueLayerChanged || safe !== text });
  };

  const deliverPiece = (piece: Uint8Array, complete: boolean, heldSince?: number): void => {
    let activePiece = piece;
    if (urlAuthorityMode !== undefined) {
      activePiece = consumeSuppressedUrlAuthority(activePiece, false);
      if (activePiece.length === 0) return;
    }
    if (applyExpiryShadow(activePiece, complete, heldSince, false)) return;
    if (!complete && !lineHold.suppressing()) {
      const overlong = findOverlongUrlUserinfo(activePiece);
      if (overlong !== undefined) {
        const prefix = decoder.decode(activePiece.subarray(0, overlong.authorityStart), { stream: true });
        releaseLines(lineHold.flush(), true);
        clearPieceContext();
        urlAuthorityMode = overlong.mode;
        encodedCarry = overlong.mode === "encoded" ? trailingPercentCarry(activePiece) : EMPTY;
        queue.push({ chunk: `${prefix}${REDACTED}`, changed: true });
        return;
      }
    }
    const text = decoder.decode(activePiece, { stream: true });
    if (!complete) {
      releaseFragment(text, false);
      return;
    }
    const line = text.endsWith("\n") ? text.slice(0, -1) : text;
    if (lineHold.suppressing()) {
      clearPieceContext();
      const released = lineHold.push(line, heldSince === undefined ? undefined : { heldSince });
      releaseLines(released, valueLayerChanged || released.length !== 1 || released[0] !== line);
      return;
    }
    const prevRaw = pieceContext;
    const prevEmitted = emittedContext;
    clearPieceContext();
    const combined = `${prevRaw}${line}`;
    const released = lineHold.push(combined, heldSince === undefined ? undefined : { heldSince });
    if (released.length === 0) {
      if (prevEmitted.length > 0) heldStripPrefix = prevEmitted;
      return;
    }
    const strippedFirst = stripEmittedPrefix(released[0] ?? "", prevEmitted);
    const adjusted = [strippedFirst, ...released.slice(1)];
    releaseLines(adjusted, valueLayerChanged || adjusted.length !== 1 || adjusted[0] !== line);
  };

  const feedBytes = (bytes: Uint8Array, heldSince?: number): void => {
    let offset = 0;
    while (offset < bytes.length) {
      const remaining = maxPieceBytes - pending.length;
      const newline = bytes.indexOf(10, offset);
      const end = Math.min(bytes.length, offset + remaining, newline < 0 ? bytes.length : newline + 1);
      pending = concatBytes(pending, bytes.subarray(offset, end));
      offset = end;
      if (pending.length === maxPieceBytes || pending.at(-1) === 10) {
        const complete = pending.at(-1) === 10;
        if (
          !complete &&
          !lineHold.suppressing() &&
          !expiryGuard.isActive() &&
          urlAuthorityMode === undefined
        ) {
          const splitAt = findSafeCapSplit(pending);
          if (splitAt < pending.length) {
            const head = pending.subarray(0, splitAt);
            pending = pending.subarray(splitAt);
            deliverPiece(head, false, heldSince);
            continue;
          }
        }
        const piece = pending;
        pending = EMPTY;
        deliverPiece(piece, complete, heldSince);
      }
    }
  };

  const releasePendingLine = (heldSince?: number): void => {
    if (pending.length === 0) return;
    let piece = pending;
    pending = EMPTY;
    if (urlAuthorityMode !== undefined) {
      piece = consumeSuppressedUrlAuthority(piece, false);
      if (piece.length === 0) return;
    }
    if (applyExpiryShadow(piece, true, heldSince, false)) return;
    const text = decoder.decode(piece, { stream: true });
    const prevRaw = pieceContext;
    const prevEmitted = emittedContext;
    clearPieceContext();
    const combined = `${prevRaw}${text}`;
    const released = lineHold.push(combined, heldSince === undefined ? undefined : { heldSince });
    if (released.length === 0) {
      if (prevEmitted.length > 0) heldStripPrefix = prevEmitted;
      return;
    }
    const adjusted = [stripEmittedPrefix(released[0] ?? "", prevEmitted), ...released.slice(1)];
    releaseLines(adjusted, true);
  };

  const expire = (): void => {
    const nowMs = timeBound?.now();
    if (nowMs === undefined) return;
    const payloadDue = payloadDeadline();
    if (payloadDue !== undefined && nowMs >= payloadDue) {
      // The committed bytes arrived when the payload hold began; a line hold
      // they open keeps that start so a second full window cannot begin.
      const heldSince = payloadHoldStart;
      const expiry = trackRedactions(() => payload.expire());
      if (expiry.bytes.length > 0) {
        const prefixBeforeExpiry = statelessUtf8.decode(pending);
        const wasActive = expiryGuard.isActive();
        // If a previous expiry was active on this line, append the intervening safe bytes first.
        if (wasActive) {
          const skip = Math.min(expirySkipBytes, pending.length);
          const between = pending.subarray(skip);
          expiryGuard.appendAfterExpiry(statelessUtf8.decode(between));
          expirySkipBytes = pending.length;
        }
        if (expiry.heldNewline) {
          // Release the partial line BEFORE arming the next line's expiry shadow.
          if (wasActive) expirySkipBytes += expiry.bytes.length;
          feedBytes(expiry.bytes, heldSince);
          releasePendingLine(heldSince);
          expiryGuard.onExpire(`${pieceContext}${prefixBeforeExpiry}`, true);
          expirySkipBytes = 0;
        } else {
          expiryGuard.onExpire(`${pieceContext}${prefixBeforeExpiry}`, false);
          expirySkipBytes = pending.length + expiry.bytes.length;
          feedBytes(expiry.bytes, heldSince);
        }
      }
      refreshPayloadHold();
    }
    const lineDue = lineHold.deadline();
    if (lineDue !== undefined && nowMs >= lineDue) releaseLines(lineHold.expire(), true);
  };

  return {
    kind: "bytes",
    feed: (bytes) => {
      // A write after the deadline fails the expired hold closed first, so a
      // possible registered-value prefix is never released raw.
      expire();
      // Bytes the value layer held arrived when that hold began; a line hold
      // they open keeps the same start instead of a second full window.
      const heldSince = payloadHoldStart;
      const safe = trackRedactions(() => payload.write(bytes));
      expiryGuard.recordWrite(bytes, payload.retainedBytes());
      feedBytes(safe, heldSince);
      refreshPayloadHold();
      return EMPTY;
    },
    end: () => {
      feedBytes(
        trackRedactions(() => payload.flush()),
        payloadHoldStart,
      );
      let piece = pending;
      pending = EMPTY;
      if (urlAuthorityMode !== undefined) {
        piece = consumeSuppressedUrlAuthority(piece, true);
      }
      if (!applyExpiryShadow(piece, false, payloadHoldStart, true)) {
        // Decode even an empty tail so a character split at a piece boundary flushes.
        const text = decoder.decode(piece);
        releaseFragment(text, true);
      }
      expiryGuard.reset();
      expirySkipBytes = 0;
      urlAuthorityMode = undefined;
      encodedCarry = EMPTY;
      clearPieceContext();
      heldStripPrefix = "";
      payloadHoldStart = undefined;
      return EMPTY;
    },
    expire,
    deadline: () => earliest(lineHold.deadline(), payloadDeadline()),
    retainedBytes: () =>
      payload.retainedBytes() +
      pending.length +
      lineHold.retainedBytes() +
      encoder.encode(pieceContext).byteLength +
      encoder.encode(emittedContext).byteLength +
      encoder.encode(heldStripPrefix).byteLength,
  };
};
