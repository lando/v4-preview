/**
 * The live byte channel shapes.
 *
 * A raw channel redacts values only and hands bytes straight through,
 * retaining each return until the caller commits its write; a held
 * channel chunks at a newline or a safe delimiter before the piece cap,
 * releases complete lines through the time-bounded line hold, and hands a cut
 * piece or the final tail to the hold's `releaseFragment`, which owns
 * suppression, prefix redaction, and the fail-closed start of the next
 * suppression.
 */
import { REDACTED, createPayloadRedactor } from "@lando/sdk/secrets";
import { LIVE_PAYLOAD_RAW_MIN_REMAINING_BYTES, LIVE_PAYLOAD_RAW_PREFIX_BYTES } from "./attributed-payload.ts";
import { type LineStreamRedactor, createLineStreamRedactor } from "./line-hold.ts";
import type { DeliveredChunk, LiveBytesChannel, LiveBytesChannelOptions } from "./live-channel.ts";
import {
  applyExpiryOverrideToLineHold,
  createPayloadExpiryGuard,
  extractPieceContext,
  unwrapUnquotedMemberSentinel,
} from "./payload-expiry-guard.ts";
import {
  type UrlAuthorityMode,
  findOverlongUrlUserinfoBytes,
  findTrailingUrlAuthorityBytes,
  stepSuppressedUrlAuthority,
  trailingPercentCarry,
} from "./url-authority.ts";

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

const isSplitBlank = (byte: number): boolean => byte === 32 || byte === 9;

const isHardSplitDelimiter = (byte: number): boolean =>
  byte === 10 ||
  byte === 13 ||
  byte === 44 || // ,
  byte === 59 || // ;
  byte === 123 || // {
  byte === 125; // }

const isSplitDelimiter = (byte: number): boolean => isSplitBlank(byte) || isHardSplitDelimiter(byte);

/**
 * True when splitting `piece` at `splitAt` (`0 < splitAt < piece.length`) does
 * not sever a key from its separator (`=`, `:`) or `Bearer` from its token.
 */
const isSafeSplitBoundary = (piece: Uint8Array, splitAt: number): boolean => {
  const prevByte = piece[splitAt - 1] ?? 0;
  if (isHardSplitDelimiter(prevByte)) return true;
  if (!isSplitBlank(prevByte)) return false;
  let beforeEnd = splitAt;
  while (beforeEnd > 0 && isSplitBlank(piece[beforeEnd - 1] ?? 0)) beforeEnd -= 1;
  if (beforeEnd === 0) return true;
  const lastBefore = piece[beforeEnd - 1] ?? 0;
  if (lastBefore === 61 || lastBefore === 58) return false; // `=` or `:`
  if (beforeEnd >= 6 && isBearerWordBytes(piece, beforeEnd - 6)) return false;
  let afterStart = splitAt;
  while (afterStart < piece.length && isSplitBlank(piece[afterStart] ?? 0)) afterStart += 1;
  const firstAfter = piece[afterStart] ?? 0;
  if (firstAfter === 61 || firstAfter === 58) return false; // `=` or `:`
  return true;
};

/**
 * Find a clean ASCII split point before `piece.length` when a line hits
 * `maxPieceBytes` without a newline, so constructs shorter than the piece cap
 * (URLs, `Bearer <token>`, assignments, JSON members, colon-quoted forms) stay
 * intact for the next piece instead of being cut mid-token.
 */
const findSafeCapSplit = (piece: Uint8Array): number => {
  const trailingUrl = findTrailingUrlAuthorityBytes(piece);
  if (trailingUrl !== undefined) {
    return trailingUrl.schemeStart > 0 ? trailingUrl.schemeStart : piece.length;
  }

  let tokenStart = piece.length;
  while (tokenStart > 0 && isBearerTokenByte(piece[tokenStart - 1] ?? 0)) tokenStart -= 1;
  if (tokenStart < piece.length) {
    let spaceStart = tokenStart;
    while (spaceStart > 0 && isSplitBlank(piece[spaceStart - 1] ?? 0)) spaceStart -= 1;
    const bearerStart = spaceStart - 6;
    if (spaceStart < tokenStart && bearerStart >= 0 && isBearerWordBytes(piece, bearerStart)) {
      return bearerStart > 0 ? bearerStart : piece.length;
    }
  }

  let cursor = piece.length;
  let bestSplit = 0;
  for (let tokens = 0; tokens < 3 && cursor > 0; tokens += 1) {
    while (cursor > 0 && isSplitBlank(piece[cursor - 1] ?? 0)) cursor -= 1;
    if (cursor === 0 || isHardSplitDelimiter(piece[cursor - 1] ?? 0)) {
      if (cursor > 0 && isSafeSplitBoundary(piece, cursor)) bestSplit = cursor;
      break;
    }
    while (cursor > 0 && !isSplitDelimiter(piece[cursor - 1] ?? 0)) cursor -= 1;
    if (cursor > 0 && isSafeSplitBoundary(piece, cursor)) bestSplit = cursor;
    if (cursor === 0 || isHardSplitDelimiter(piece[cursor - 1] ?? 0)) break;
  }
  return bestSplit > 0 ? bestSplit : piece.length;
};

const stripEmittedPrefix = (text: string, prefix: string): string => {
  if (prefix.length === 0) return text;
  if (text.startsWith(prefix)) return text.slice(prefix.length);
  let common = 0;
  const limit = Math.min(text.length, prefix.length);
  while (common < limit && text.charCodeAt(common) === prefix.charCodeAt(common)) common += 1;
  return text.slice(common);
};

/**
 * What `masked`, the masked form of `context` plus `fresh`, adds to the output
 * when `emitted` is how that context printed.
 *
 * A mask can end inside the context and change what is already out. The text
 * between masks is unchanged, so those parts are found in the raw text from its
 * end until one of them, or the mask after it, holds the end of the context.
 * Every result is a tail of `masked`.
 */
const addedOutput = (masked: string, emitted: string, context: string, fresh: string): string => {
  if (masked.startsWith(emitted)) return masked.slice(emitted.length);
  const raw = `${context}${fresh}`;
  let maskedEnd = masked.length;
  let rawEnd = raw.length;
  while (maskedEnd > 0) {
    const mask = masked.slice(0, maskedEnd).lastIndexOf(REDACTED);
    const partStart = mask === -1 ? 0 : mask + REDACTED.length;
    // A `Bearer` mask also rewrites the blanks before it.
    const part = masked.slice(partStart, maskedEnd).trimEnd();
    const at = raw.slice(0, rawEnd).lastIndexOf(part);
    if (at === -1) break;
    if (at + part.length <= context.length) return masked.slice(maskedEnd);
    if (at <= context.length) return masked.slice(partStart + context.length - at);
    maskedEnd = Math.max(mask, 0);
    rawEnd = at;
  }
  return stripEmittedPrefix(masked, emitted);
};

const encoder = new TextEncoder();
const statelessUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const createRawBytesChannel = (
  options: LiveBytesChannelOptions,
): Omit<LiveBytesChannel, "queue" | "shift"> => {
  const { timeBound } = options;
  const payload = createPayloadRedactor(options.payloadValues);
  // Set by the write that first left a possible prefix held, cleared when
  // it resolves or commits, so trickling extensions cannot extend the hold.
  let holdStart: number | undefined;
  // Bytes handed to the caller but not yet committed after a successful
  // write. The matcher commits a hold before the caller writes, so
  // without this retention a refused write would lose the released tail
  // for the rest of the quiet wait: the next return re-presents these
  // bytes ahead of any new release, in order, exactly once.
  let undelivered: Uint8Array = EMPTY;
  let undeliveredSince: number | undefined;
  const holdDeadline = (): number | undefined =>
    holdStart === undefined || timeBound === undefined ? undefined : holdStart + timeBound.maxHeldMillis;
  const deadline = (): number | undefined => {
    const retryDeadline =
      undelivered.length === 0 || timeBound === undefined || undeliveredSince === undefined
        ? undefined
        : undeliveredSince + timeBound.maxHeldMillis;
    const held = holdDeadline();
    if (held === undefined) return retryDeadline;
    return retryDeadline === undefined ? held : Math.min(held, retryDeadline);
  };
  const refreshHold = (): void => {
    if (!payload.holdsPending()) holdStart = undefined;
    else holdStart ??= timeBound?.now();
  };
  // Present newly released bytes behind any uncommitted ones and retain
  // the whole return until the caller commits it. The retained copy is
  // private: a returned view may alias input the caller reuses.
  const present = (fresh: Uint8Array): Uint8Array => {
    const out = concatBytes(undelivered, fresh);
    undelivered = out.length === 0 ? EMPTY : new Uint8Array(out);
    undeliveredSince = out.length === 0 ? undefined : timeBound?.now();
    return out;
  };
  return {
    kind: "bytes",
    feed: (bytes) => {
      const safe = payload.write(bytes);
      refreshHold();
      return present(safe);
    },
    end: () => {
      const tail = payload.flush();
      holdStart = undefined;
      return present(tail);
    },
    barrier: () => {
      // A barrier always commits masked, whatever the clock says.
      const { bytes } = payload.expire();
      payload.boundary();
      holdStart = undefined;
      return present(bytes);
    },
    expire: () => {
      const due = holdDeadline();
      if (due === undefined || timeBound === undefined || timeBound.now() < due) {
        // Nothing new to commit; re-present any uncommitted bytes so a
        // refused expiry write retries instead of expiring empty.
        return present(EMPTY);
      }
      const { bytes } = payload.expire({
        rawPrefixUpToBytes: LIVE_PAYLOAD_RAW_PREFIX_BYTES,
        rawPrefixMinRemainingBytes: LIVE_PAYLOAD_RAW_MIN_REMAINING_BYTES,
      });
      holdStart = undefined;
      return present(bytes);
    },
    commitReturned: () => {
      undelivered = EMPTY;
      undeliveredSince = undefined;
    },
    deadline,
    retainedBytes: () => payload.retainedBytes() + undelivered.length,
  };
};

export const createBytesChannel = (
  options: LiveBytesChannelOptions,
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
  // Bounded trailing context carried across a piece-cap cut on the same line
  // (used when a single construct itself exceeds `maxPieceBytes`).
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
    if (urlAuthorityMode === undefined) return piece;
    const step = stepSuppressedUrlAuthority(piece, urlAuthorityMode, encodedCarry, isEnd);
    urlAuthorityMode = step.nextMode;
    encodedCarry = step.nextCarry;
    return step.remainder;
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
      complete || isEnd
        ? expiryGuard.finishLine(redactor, lineHold)
        : expiryGuard.evaluateFragment(redactor, lineHold);
    if (override === undefined) return false;
    const text = decoder.decode(piece, { stream: !isEnd });
    const prevEmitted = emittedContext;
    clearPieceContext();
    const emitted = applyExpiryOverrideToLineHold(
      lineHold,
      override,
      () => {
        if (complete) {
          const line = text.endsWith("\n") ? text.slice(0, -1) : text;
          return lineHold.push(line, heldSince === undefined ? undefined : { heldSince }).length > 0;
        }
        return lineHold.releaseFragment(text, { final: isEnd }).length > 0;
      },
      (line) => stripEmittedPrefix(line, prevEmitted),
    );
    if (emitted.length === 0) return true;
    if (complete) {
      releaseLines(emitted, true);
    } else {
      if (emitted.length > 1) releaseLines(emitted.slice(0, -1), true);
      const last = emitted[emitted.length - 1] ?? "";
      queue.push({ chunk: last, changed: true });
    }
    return true;
  };

  const releaseFragment = (text: string, isEnd = false): void => {
    releaseLines(lineHold.flush(), true);
    if (lineHold.suppressing()) {
      clearPieceContext();
      const safe = lineHold.releaseFragment(text, { final: isEnd });
      if (safe.length > 0) queue.push({ chunk: safe, changed: valueLayerChanged || safe !== text });
      return;
    }
    const prevRaw = pieceContext;
    const prevEmitted = emittedContext;
    const combined = `${prevRaw}${text}`;
    // The hold owns what a cut piece means: consume a released value's
    // continuation, prefix-redact the rest, and fail closed into a new
    // suppression when the piece itself opens a construct.
    const safeCombined = lineHold.releaseFragment(combined, { final: isEnd });
    const safe = addedOutput(safeCombined, prevEmitted, prevRaw, text);
    if (isEnd || lineHold.suppressing()) {
      clearPieceContext();
    } else if (safeCombined === combined) {
      pieceContext = extractPieceContext(combined);
      emittedContext = pieceContext;
    } else {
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
      const overlong = findOverlongUrlUserinfoBytes(activePiece);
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
    const [first = "", ...rest] = released;
    const adjusted = [
      rest.length === 0
        ? addedOutput(first, prevEmitted, prevRaw, line)
        : stripEmittedPrefix(first, prevEmitted),
      ...rest,
    ];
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

  const commitPayloadPrefix = (): void => {
    // A line hold opened by these bytes keeps the original payload deadline.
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
  };

  const expire = (): void => {
    const nowMs = timeBound?.now();
    if (nowMs === undefined) return;
    const payloadDue = payloadDeadline();
    if (payloadDue !== undefined && nowMs >= payloadDue) commitPayloadPrefix();
    const lineDue = lineHold.deadline();
    if (lineDue !== undefined && nowMs >= lineDue) releaseLines(lineHold.expire(), true);
  };

  return {
    kind: "bytes",
    barrier: () => {
      commitPayloadPrefix();
      payload.boundary();
      return EMPTY;
    },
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
    expire: () => {
      expire();
      return EMPTY;
    },
    // Held bytes queue instead of returning; `shift` acknowledges them.
    commitReturned: () => {},
    deadline: () => earliest(lineHold.deadline(), payloadDeadline()),
    retainedBytes: () =>
      payload.retainedBytes() +
      pending.length +
      encodedCarry.byteLength +
      lineHold.retainedBytes() +
      encoder.encode(pieceContext).byteLength +
      encoder.encode(emittedContext).byteLength +
      encoder.encode(heldStripPrefix).byteLength,
  };
};
