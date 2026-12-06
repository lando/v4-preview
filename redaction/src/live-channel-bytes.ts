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
import { createPayloadExpiryGuard } from "./payload-expiry-guard.ts";

export const EMPTY = new Uint8Array(0);
export const DEFAULT_MAX_PIECE_BYTES = 65_536;
const MAX_PIECE_CONTEXT = 512;
const MAX_URL_HOLDBACK = 512;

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

/**
 * If a capped piece ends mid-URL authority (`scheme://user:pass` with no
 * authority terminator yet, honoring embedded quotes the same way
 * `URL_USERINFO_PATTERN` does) or mid-`Bearer <token>` (where a prose-like
 * token prefix such as `Bearer hunter|2sekret` could otherwise leak before the
 * rest of the token proves it is a credential), return the byte offset where
 * that construct starts so it stays intact for the next piece.
 */
const findSafeCapSplit = (piece: Uint8Array): number => {
  const minScan = Math.max(0, piece.length - MAX_URL_HOLDBACK);
  for (let index = piece.length - 3; index >= minScan; index -= 1) {
    if (piece[index] !== 58 || piece[index + 1] !== 47 || piece[index + 2] !== 47) continue;
    let terminated = false;
    for (let after = index + 3; after < piece.length; after += 1) {
      const byte = piece[after] ?? 0;
      if (isUrlAuthorityHardStopByte(byte)) {
        terminated = true;
        break;
      }
      if ((byte === 34 || byte === 39) && isQuoteFollowStopByte(piece[after + 1])) {
        terminated = true;
        break;
      }
    }
    if (terminated) break;
    let schemeStart = index;
    while (schemeStart > minScan && isSchemeByte(piece[schemeStart - 1] ?? 0)) schemeStart -= 1;
    if (schemeStart > 0 && schemeStart < index) return schemeStart;
    break;
  }
  let tokenStart = piece.length;
  while (tokenStart > minScan && isBearerTokenByte(piece[tokenStart - 1] ?? 0)) tokenStart -= 1;
  if (tokenStart < piece.length) {
    let spaceStart = tokenStart;
    while (spaceStart > minScan && (piece[spaceStart - 1] === 32 || piece[spaceStart - 1] === 9))
      spaceStart -= 1;
    const bearerStart = spaceStart - 6;
    if (spaceStart < tokenStart && bearerStart > 0 && isBearerWordBytes(piece, bearerStart)) {
      return bearerStart;
    }
  }
  return piece.length;
};

const isHardContextDelimiter = (code: number): boolean =>
  code === 10 ||
  code === 13 ||
  code === 44 || // ,
  code === 59 || // ;
  code === 123 || // {
  code === 125; // }

const isContextDelimiter = (code: number): boolean =>
  code === 32 || code === 9 || isHardContextDelimiter(code);

/**
 * Extract the bounded trailing context of a cut piece (up to three
 * whitespace-separated tokens without crossing a hard delimiter) so a construct
 * straddling the cap (`DB_PASS|WORD=x`, `DB_PASSWORD = hunt|er2`,
 * `{"password": 1234|5678}`, `Bearer abc|def`) is judged with its key intact.
 */
const extractPieceContext = (raw: string): string => {
  if (raw.length === 0) return "";
  const minStart = Math.max(0, raw.length - MAX_PIECE_CONTEXT);
  let cursor = raw.length;
  for (let tokens = 0; tokens < 3 && cursor > minStart; tokens += 1) {
    while (cursor > minStart && (raw.charCodeAt(cursor - 1) === 32 || raw.charCodeAt(cursor - 1) === 9))
      cursor -= 1;
    if (cursor <= minStart || isHardContextDelimiter(raw.charCodeAt(cursor - 1))) break;
    while (cursor > minStart && !isContextDelimiter(raw.charCodeAt(cursor - 1))) cursor -= 1;
    if (cursor <= minStart || isHardContextDelimiter(raw.charCodeAt(cursor - 1))) break;
  }
  if (cursor > minStart) cursor -= 1;
  return raw.slice(cursor);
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
  // Byte offset inside `pending` where post-expiry bytes begin (0 when `heldNewline` released the prior line).
  let expiryPendingOffset = 0;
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

  const applyExpiryShadow = (
    piece: Uint8Array,
    complete: boolean,
    heldSince?: number,
    isEnd = false,
  ): boolean => {
    if (!expiryGuard.isActive()) return false;
    const tailBytes = piece.subarray(Math.min(expiryPendingOffset, piece.length));
    expiryPendingOffset = 0;
    const rawTailText = statelessUtf8.decode(tailBytes);
    const afterExpiry = complete && rawTailText.endsWith("\n") ? rawTailText.slice(0, -1) : rawTailText;
    expiryGuard.appendAfterExpiry(afterExpiry);
    const override = expiryGuard.finishLine(redactor);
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
    } else {
      pieceContext = extractPieceContext(combined);
      emittedContext = safeCombined === combined ? pieceContext : redactor.redactPrefix(pieceContext);
    }
    if (safe.length > 0) queue.push({ chunk: safe, changed: valueLayerChanged || safe !== text });
  };

  const deliverPiece = (piece: Uint8Array, complete: boolean, heldSince?: number): void => {
    if (applyExpiryShadow(piece, complete, heldSince, false)) return;
    const text = decoder.decode(piece, { stream: true });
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
        if (!complete && !lineHold.suppressing() && !expiryGuard.isActive()) {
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
    const piece = pending;
    pending = EMPTY;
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
          const between = pending.subarray(Math.min(expiryPendingOffset, pending.length));
          expiryGuard.appendAfterExpiry(statelessUtf8.decode(between));
        }
        if (expiry.heldNewline) {
          // Release the partial line BEFORE arming the next line's expiry shadow.
          feedBytes(expiry.bytes, heldSince);
          releasePendingLine(heldSince);
          expiryGuard.onExpire(`${pieceContext}${prefixBeforeExpiry}`, true);
          expiryPendingOffset = 0;
        } else {
          const pendingBefore = pending.length;
          feedBytes(expiry.bytes, heldSince);
          // If feeding `[redacted]` triggered a piece-cap split, keep only the
          // current post-split prefix so `stripEmittedPrefix` stays aligned.
          const currentPrefix =
            pending.length < pendingBefore + expiry.bytes.length
              ? `${pieceContext}${statelessUtf8.decode(
                  pending.subarray(0, Math.max(0, pending.length - expiry.bytes.length)),
                )}`
              : `${pieceContext}${prefixBeforeExpiry}`;
          expiryGuard.onExpire(currentPrefix, false);
          expiryPendingOffset = pending.length;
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
      const piece = pending;
      pending = EMPTY;
      if (!applyExpiryShadow(piece, false, payloadHoldStart, true)) {
        // Decode even an empty tail so a character split at a piece boundary flushes.
        const text = decoder.decode(piece);
        releaseFragment(text, true);
      }
      expiryGuard.reset();
      expiryPendingOffset = 0;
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
