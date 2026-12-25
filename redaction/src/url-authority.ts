/**
 * Shared URL-authority boundary and userinfo inspection for streaming redactors.
 *
 * Complete-text URL masking lives in `@lando/sdk/secrets` (`url-userinfo.ts`).
 * On a piece-capped live byte stream (or a mid-line payload-expiry shadow), an
 * authority can straddle a 64 KiB boundary before `@` / `%40` or a terminator
 * arrives. This module is the single source of truth for:
 * - finding an unterminated trailing URL authority (raw `scheme://...` or
 *   percent-encoded `scheme%3A%2F%2F...`),
 * - detecting when an unterminated authority carries userinfo (`user:pass` or
 *   password-only `:pass`, raw or encoded) rather than a `:port` or IPv6 host,
 * - suppressing remaining bytes of an overlong authority until its terminator
 *   while preserving the final `@host` / `%40host` suffix.
 */

export type UrlAuthorityMode = "raw" | "encoded";

export interface TrailingUrlAuthority {
  readonly schemeStart: number;
  readonly authorityStart: number;
  readonly mode: UrlAuthorityMode;
}

export interface UnterminatedUrlUserinfo {
  readonly authorityStart: number;
  readonly mode: UrlAuthorityMode;
}

export interface SuppressedUrlStep {
  /** Surviving bytes to deliver (empty when the entire piece stayed inside the authority). */
  readonly remainder: Uint8Array;
  /** `undefined` once the authority ended; otherwise the mode still being suppressed. */
  readonly nextMode: UrlAuthorityMode | undefined;
  /** 0–2 trailing `%` bytes retained across a cut while suppressing an encoded authority. */
  readonly nextCarry: Uint8Array;
}

const EMPTY = new Uint8Array(0);

const isAsciiLetterCode = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const isSchemeCode = (code: number): boolean =>
  isAsciiLetterCode(code) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;

const isUrlAuthorityHardStopCode = (code: number): boolean =>
  code <= 32 ||
  code === 47 || // /
  code === 63 || // ?
  code === 35 || // #
  code === 60 || // <
  code === 62 || // >
  code === 123 || // {
  code === 125; // }

const isQuoteFollowStopCode = (code: number): boolean =>
  code >= 0 &&
  (code <= 32 ||
    code === 44 || // ,
    code === 58 || // :
    code === 125 || // }
    code === 93 || // ]
    code === 41); // )

const isAsciiHexCode = (code: number, upper: number): boolean =>
  code === upper || (upper >= 65 && upper <= 70 && code === upper + 32);

type CodeAt = (index: number) => number;

const isEncodedSeq = (codeAt: CodeAt, length: number, at: number, hi: number, lo: number): boolean =>
  at >= 0 &&
  at + 2 < length &&
  codeAt(at) === 37 &&
  isAsciiHexCode(codeAt(at + 1), hi) &&
  isAsciiHexCode(codeAt(at + 2), lo);

const isEncodedSchemeSep = (codeAt: CodeAt, length: number, at: number): boolean =>
  isEncodedSeq(codeAt, length, at, 51, 65) && // %3A
  isEncodedSeq(codeAt, length, at + 3, 50, 70) && // %2F
  isEncodedSeq(codeAt, length, at + 6, 50, 70); // %2F

const isEncodedAuthorityTerminator = (codeAt: CodeAt, length: number, at: number): boolean =>
  isEncodedSeq(codeAt, length, at, 50, 70) || // %2F
  isEncodedSeq(codeAt, length, at, 51, 70) || // %3F
  isEncodedSeq(codeAt, length, at, 50, 51); // %23

const MAX_DNS_HOSTNAME_BYTES = 255;

const isNonPortTail = (
  codeAt: CodeAt,
  length: number,
  authorityStart: number,
  colonAt: number,
  sepLen: number,
): boolean => {
  // Password-only form (`scheme://:password` or `scheme%3A%2F%2F%3Apassword`) or a
  // pre-colon label longer than any legal DNS hostname (RFC 1035) is never `host:port`.
  if (colonAt === authorityStart || colonAt - authorityStart > MAX_DNS_HOSTNAME_BYTES) return true;
  const afterStart = colonAt + sepLen;
  const afterLen = length - afterStart;
  if (afterLen === 0) return false;
  if (afterLen > 5) return true;
  for (let index = afterStart; index < length; index += 1) {
    const code = codeAt(index);
    if (code < 48 || code > 57) return true;
  }
  return false;
};

const scanTrailingUrlAuthority = (codeAt: CodeAt, length: number): TrailingUrlAuthority | undefined => {
  let encodedTerminated = false;
  for (let index = length - 1; index >= 0; index -= 1) {
    const code = codeAt(index);
    if (code === 47) {
      if (index >= 2 && codeAt(index - 1) === 47 && codeAt(index - 2) === 58) {
        let schemeStart = index - 2;
        while (schemeStart > 0 && isSchemeCode(codeAt(schemeStart - 1))) schemeStart -= 1;
        if (schemeStart < index - 2 && isAsciiLetterCode(codeAt(schemeStart))) {
          return { schemeStart, authorityStart: index + 1, mode: "raw" };
        }
      }
      return undefined;
    }
    if (code === 37 && !encodedTerminated) {
      const encodedSep = isEncodedSchemeSep(codeAt, length, index)
        ? index
        : isEncodedSchemeSep(codeAt, length, index - 3)
          ? index - 3
          : isEncodedSchemeSep(codeAt, length, index - 6)
            ? index - 6
            : -1;
      if (encodedSep >= 0) {
        let schemeStart = encodedSep;
        while (schemeStart > 0 && isSchemeCode(codeAt(schemeStart - 1))) schemeStart -= 1;
        if (schemeStart < encodedSep && isAsciiLetterCode(codeAt(schemeStart))) {
          return { schemeStart, authorityStart: encodedSep + 9, mode: "encoded" };
        }
        return undefined;
      }
      if (isEncodedAuthorityTerminator(codeAt, length, index)) encodedTerminated = true;
    }
    if (isUrlAuthorityHardStopCode(code)) return undefined;
    if (code === 38) encodedTerminated = true;
    if (code === 34 || code === 39) {
      encodedTerminated = true;
      const next = index + 1 < length ? codeAt(index + 1) : -1;
      if (isQuoteFollowStopCode(next)) return undefined;
    }
  }
  return undefined;
};

const scanUnterminatedUrlUserinfo = (
  codeAt: CodeAt,
  length: number,
  requireStartZero: boolean,
): UnterminatedUrlUserinfo | undefined => {
  const trailing = scanTrailingUrlAuthority(codeAt, length);
  if (trailing === undefined) return undefined;
  if (requireStartZero && trailing.schemeStart !== 0) return undefined;
  const { authorityStart, mode } = trailing;
  if (authorityStart >= length) return undefined;
  if (codeAt(authorityStart) === 91) return undefined; // IPv6 bracketed host
  if (mode === "encoded" && isEncodedSeq(codeAt, length, authorityStart, 53, 66)) return undefined; // %5B
  // An entire capped piece whose unterminated authority already exceeds the
  // maximum legal DNS hostname length cannot be a bare host (it may be an
  // overlong username before `:password@host`), so fail closed immediately.
  if (requireStartZero && length - authorityStart > MAX_DNS_HOSTNAME_BYTES) {
    return { authorityStart, mode };
  }
  if (mode === "raw") {
    let colonAt = -1;
    for (let cursor = authorityStart; cursor < length; cursor += 1) {
      if (codeAt(cursor) === 58) {
        colonAt = cursor;
        break;
      }
    }
    if (colonAt < authorityStart) return undefined;
    return isNonPortTail(codeAt, length, authorityStart, colonAt, 1) ? { authorityStart, mode } : undefined;
  }
  for (let cursor = authorityStart; cursor + 2 < length; cursor += 1) {
    if (isEncodedSeq(codeAt, length, cursor, 51, 65)) {
      return isNonPortTail(codeAt, length, authorityStart, cursor, 3) ? { authorityStart, mode } : undefined;
    }
  }
  return undefined;
};

/** Find an unterminated trailing URL authority in a byte buffer. */
export const findTrailingUrlAuthorityBytes = (piece: Uint8Array): TrailingUrlAuthority | undefined =>
  scanTrailingUrlAuthority((index) => piece[index] ?? 0, piece.length);

/**
 * Detect when an entire capped piece starting at byte 0 is a single
 * unterminated URL authority carrying userinfo (raw or percent-encoded).
 */
export const findOverlongUrlUserinfoBytes = (piece: Uint8Array): UnterminatedUrlUserinfo | undefined =>
  scanUnterminatedUrlUserinfo((index) => piece[index] ?? 0, piece.length, true);

/**
 * True when a string shadow ends inside an unterminated URL authority carrying
 * userinfo (raw or percent-encoded).
 */
export const hasUnterminatedUrlUserinfoText = (text: string): boolean =>
  scanUnterminatedUrlUserinfo((index) => text.charCodeAt(index), text.length, false) !== undefined;

/** Copy 0–2 trailing `%` bytes so `%40`/`%2F`/`%3F`/`%23` straddling a cut still match. */
export const trailingPercentCarry = (piece: Uint8Array): Uint8Array => {
  if (piece.length >= 1 && piece[piece.length - 1] === 37) return piece.slice(piece.length - 1);
  if (piece.length >= 2 && piece[piece.length - 2] === 37) return piece.slice(piece.length - 2);
  return EMPTY;
};

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left);
  out.set(right, left.byteLength);
  return out;
};

/**
 * Consume bytes inside a suppressed overlong URL authority until its terminator
 * (or stream end), preserving the final `@host` / `%40host` suffix if present.
 */
export const stepSuppressedUrlAuthority = (
  piece: Uint8Array,
  mode: UrlAuthorityMode,
  carry: Uint8Array,
  isEnd: boolean,
): SuppressedUrlStep => {
  const combined = mode === "encoded" && carry.length > 0 ? concatBytes(carry, piece) : piece;
  const codeAt: CodeAt = (index) => combined[index] ?? 0;
  let authEnd = combined.length;
  for (let index = 0; index < combined.length; index += 1) {
    const byte = combined[index] ?? 0;
    if (isUrlAuthorityHardStopCode(byte)) {
      authEnd = index;
      break;
    }
    if (mode === "encoded") {
      if (byte === 38 || byte === 34 || byte === 39) {
        authEnd = index;
        break;
      }
      if (byte === 37 && isEncodedAuthorityTerminator(codeAt, combined.length, index)) {
        authEnd = index;
        break;
      }
    } else if ((byte === 34 || byte === 39) && isQuoteFollowStopCode(combined[index + 1] ?? -1)) {
      authEnd = index;
      break;
    }
  }
  if (authEnd === combined.length && !isEnd) {
    return {
      remainder: EMPTY,
      nextMode: mode,
      nextCarry: mode === "encoded" ? trailingPercentCarry(combined) : EMPTY,
    };
  }
  let lastAt = -1;
  if (mode === "encoded") {
    for (let index = authEnd - 3; index >= 0; index -= 1) {
      if (isEncodedSeq(codeAt, combined.length, index, 52, 48)) {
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
  return {
    remainder: combined.subarray(lastAt >= 0 ? lastAt : authEnd),
    nextMode: undefined,
    nextCarry: EMPTY,
  };
};
