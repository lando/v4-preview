/**
 * Fail-closed guard for live streams after `PayloadRedactor.expire()`.
 *
 * When a value-layer hold times out mid-line, `PayloadRedactor.expire()`
 * replaces the withheld bytes with `[redacted]`. If those withheld bytes were
 * part of a credential key (`API_SECRET_KEY`, `"password"`, `Bearer`,
 * `password=`), the downstream pattern layer sees `[redacted]=value` instead of
 * the key and could release `value` unmasked.
 *
 * This guard tracks the exact bytes currently withheld by the payload redactor
 * (bounded by `payload.retainedBytes()` — at most the longest registered value)
 * and, ONLY after `payload.expire()` commits bytes, evaluates the pattern layer
 * against the unrewritten line shadow. No raw byte of the shadow is ever
 * emitted: if the shadow reveals a pattern match or open construct touching the
 * post-expiry tail, the line fails closed to `[redacted]` and hands any open
 * multiline construct to the line hold's continuation suppressor.
 */
import {
  type OpenSecretConstruct,
  REDACTED,
  type Redactor,
  findOpenSecretConstruct,
} from "@lando/sdk/secrets";

const EMPTY = new Uint8Array(0);
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const MAX_SHADOW_CONTEXT = 512;
const QUOTED_DOUBLE_SENTINEL = `"${REDACTED}"`;
const QUOTED_SINGLE_SENTINEL = `'${REDACTED}'`;

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left);
  out.set(right, left.byteLength);
  return out;
};

const isHardContextDelimiter = (code: number): boolean =>
  code === 10 ||
  code === 13 ||
  code === 44 || // ,
  code === 59 || // ;
  code === 123 || // {
  code === 125; // }

const isContextBlank = (code: number): boolean => code === 32 || code === 9;

const isContextDelimiter = (code: number): boolean => isContextBlank(code) || isHardContextDelimiter(code);

/**
 * Extract the bounded trailing context of a cut piece (up to three
 * whitespace-separated tokens without crossing a hard delimiter) so a construct
 * straddling the cap (`DB_PASS|WORD=x`, `DB_PASSWORD = hunt|er2`,
 * `{"password": 1234|5678}`, `Bearer abc|def`) is judged with its key intact.
 */
export const extractPieceContext = (raw: string): string => {
  if (raw.length === 0) return "";
  const minStart = Math.max(0, raw.length - MAX_SHADOW_CONTEXT);
  let cursor = raw.length;
  for (let tokens = 0; tokens < 3 && cursor > minStart; tokens += 1) {
    while (cursor > minStart && isContextBlank(raw.charCodeAt(cursor - 1))) cursor -= 1;
    if (cursor <= minStart || isHardContextDelimiter(raw.charCodeAt(cursor - 1))) break;
    while (cursor > minStart && !isContextDelimiter(raw.charCodeAt(cursor - 1))) cursor -= 1;
    if (cursor <= minStart || isHardContextDelimiter(raw.charCodeAt(cursor - 1))) break;
  }
  if (cursor > minStart) cursor -= 1;
  return raw.slice(cursor);
};

/**
 * When a JSON/object member had an unquoted value (`"password": 1234`) cut at
 * the piece cap, `redactPrefix` wraps `[redacted]` in quotes (`"[redacted]"`).
 * Strip those synthetic quotes from carry-over context so the next piece's
 * continuation (`5678}`) stays glued onto `[redacted]` and is still masked.
 */
export const unwrapUnquotedMemberSentinel = (raw: string, redactedTail: string): string => {
  const lastRaw = raw.charCodeAt(raw.length - 1);
  if (lastRaw === 34 || lastRaw === 39) return redactedTail;
  if (redactedTail.endsWith(QUOTED_DOUBLE_SENTINEL) || redactedTail.endsWith(QUOTED_SINGLE_SENTINEL)) {
    return `${redactedTail.slice(0, -(REDACTED.length + 2))}${REDACTED}`;
  }
  return redactedTail;
};

const isSchemeChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 43 ||
  code === 45 ||
  code === 46;

const isUrlHardStop = (code: number): boolean =>
  code <= 32 ||
  code === 47 || // /
  code === 63 || // ?
  code === 35 || // #
  code === 60 || // <
  code === 62 || // >
  code === 123 || // {
  code === 125; // }

const isQuoteFollowStop = (code: number): boolean =>
  !Number.isNaN(code) &&
  (code <= 32 || code === 44 || code === 58 || code === 125 || code === 93 || code === 41);

const isAsciiHexChar = (code: number, upper: number): boolean =>
  code === upper || (upper >= 65 && upper <= 70 && code === upper + 32);

const isEncodedChar = (text: string, at: number, hi: number, lo: number): boolean =>
  at >= 0 &&
  at + 2 < text.length &&
  text.charCodeAt(at) === 37 &&
  isAsciiHexChar(text.charCodeAt(at + 1), hi) &&
  isAsciiHexChar(text.charCodeAt(at + 2), lo);

const isEncodedSchemeSepStr = (text: string, at: number): boolean =>
  isEncodedChar(text, at, 51, 65) && // %3A
  isEncodedChar(text, at + 3, 50, 70) && // %2F
  isEncodedChar(text, at + 6, 50, 70); // %2F

const isNonPortTail = (text: string, authorityStart: number, colonAt: number, sepLen: number): boolean => {
  if (colonAt === authorityStart) return true; // password-only form (`scheme://:password`)
  const afterStart = colonAt + sepLen;
  const afterLen = text.length - afterStart;
  if (afterLen === 0) return colonAt - authorityStart >= 256;
  if (afterLen > 5) return true;
  for (let index = afterStart; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) return true;
  }
  return false;
};

/**
 * True when `text` ends inside an unterminated raw (`scheme://user:pass...` or
 * `scheme://:pass...`) or percent-encoded (`scheme%3A%2F%2F...`) URL authority
 * whose post-colon tail cannot be a TCP port, so an overlong password cannot
 * leak before `@`/`%40` arrives in a later fragment.
 */
const hasUnterminatedUrlUserinfo = (text: string): boolean => {
  let authorityStart = -1;
  let encoded = false;
  let encodedTerminated = false;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const code = text.charCodeAt(index);
    if (code === 47) {
      if (index >= 2 && text.charCodeAt(index - 1) === 47 && text.charCodeAt(index - 2) === 58) {
        let schemeStart = index - 2;
        while (schemeStart > 0 && isSchemeChar(text.charCodeAt(schemeStart - 1))) schemeStart -= 1;
        if (schemeStart < index - 2) authorityStart = index + 1;
      }
      break;
    }
    if (code === 37 && !encodedTerminated) {
      const encodedSep = isEncodedSchemeSepStr(text, index)
        ? index
        : isEncodedSchemeSepStr(text, index - 3)
          ? index - 3
          : isEncodedSchemeSepStr(text, index - 6)
            ? index - 6
            : -1;
      if (encodedSep >= 0) {
        let schemeStart = encodedSep;
        while (schemeStart > 0 && isSchemeChar(text.charCodeAt(schemeStart - 1))) schemeStart -= 1;
        if (schemeStart < encodedSep) {
          authorityStart = encodedSep + 9;
          encoded = true;
        }
        break;
      }
      if (
        isEncodedChar(text, index, 50, 70) || // %2F
        isEncodedChar(text, index, 51, 70) || // %3F
        isEncodedChar(text, index, 50, 51) // %23
      ) {
        encodedTerminated = true;
      }
    }
    if (isUrlHardStop(code)) break;
    if (code === 38) encodedTerminated = true;
    if (code === 34 || code === 39) {
      encodedTerminated = true;
      if (isQuoteFollowStop(text.charCodeAt(index + 1))) break;
    }
  }
  if (authorityStart < 0 || authorityStart >= text.length) return false;
  if (text.charCodeAt(authorityStart) === 91) return false; // IPv6 bracketed host
  if (!encoded) {
    const colonAt = text.indexOf(":", authorityStart);
    return colonAt >= authorityStart && isNonPortTail(text, authorityStart, colonAt, 1);
  }
  if (isEncodedChar(text, authorityStart, 53, 66)) return false; // %5B IPv6 host
  for (let cursor = authorityStart; cursor + 2 < text.length; cursor += 1) {
    if (isEncodedChar(text, cursor, 51, 65)) {
      return isNonPortTail(text, authorityStart, cursor, 3);
    }
  }
  return false;
};

/**
 * Compact an unmatched mid-line shadow to at most `MAX_SHADOW_CONTEXT` chars
 * while preserving key/introducer context across 64 KiB piece-cap cuts.
 */
const compactUnmatchedShadow = (shadow: string): string => {
  if (shadow.length <= MAX_SHADOW_CONTEXT) return shadow;
  let end = shadow.length;
  while (end > 0 && isContextBlank(shadow.charCodeAt(end - 1))) end -= 1;
  const hadTrailingBlank = end < shadow.length;
  const core = hadTrailingBlank ? shadow.slice(0, end) : shadow;
  const suffix = hadTrailingBlank ? " " : "";
  const budget = MAX_SHADOW_CONTEXT - suffix.length;
  if (core.length <= budget) return `${core}${suffix}`;
  let tokenStart = core.length;
  while (tokenStart > 0 && !isContextDelimiter(core.charCodeAt(tokenStart - 1))) tokenStart -= 1;
  let contextStart = tokenStart;
  for (let extra = 0; extra < 2 && contextStart > 0; extra += 1) {
    let probe = contextStart;
    while (probe > 0 && isContextBlank(core.charCodeAt(probe - 1))) probe -= 1;
    if (probe === 0 || isContextDelimiter(core.charCodeAt(probe - 1))) break;
    while (probe > 0 && !isContextDelimiter(core.charCodeAt(probe - 1))) probe -= 1;
    if (core.length - probe > budget && extra > 0) break;
    contextStart = probe;
  }
  const span = core.slice(contextStart);
  if (span.length <= budget) return `${span}${suffix}`;
  const headLen = Math.floor((budget - 1) / 2);
  const tailLen = budget - 1 - headLen;
  return `${span.slice(0, headLen)}_${span.slice(span.length - tailLen)}${suffix}`;
};

interface ActiveExpiryShadow {
  readonly beforeExpiry: string;
  readonly withheld: string;
  afterExpiry: string;
}

export interface ExpiryShadowOverride {
  readonly line: string;
  readonly shadowRedacted: string;
  readonly open: OpenSecretConstruct | undefined;
}

export interface PayloadExpiryGuard {
  /** Record raw bytes just fed to `payload.write` and its resulting `retainedBytes()`. */
  readonly recordWrite: (rawBytes: Uint8Array, retainedBytes: number) => void;
  /** Record a `payload.expire()` commit; `prefixBeforeExpiry` is the safe text already on this line. */
  readonly onExpire: (prefixBeforeExpiry: string, heldNewline: boolean) => void;
  /** Append safe post-expiry text arriving on the current line (before `\n`). */
  readonly appendAfterExpiry: (text: string) => void;
  /** True while the current line carries an unverified post-expiry tail. */
  readonly isActive: () => boolean;
  /**
   * Evaluate a mid-line fragment (e.g. a 64 KiB piece-cap cut before `\n`)
   * against the unrewritten shadow while keeping a bounded compacted shadow
   * active for the remainder of the line. Returns `undefined` when the
   * fragment's post-expiry tail has no hidden pattern match, open construct,
   * or unterminated URL userinfo; otherwise returns the fail-closed override.
   */
  readonly evaluateFragment: (redactor: Pick<Redactor, "redactPrefix">) => ExpiryShadowOverride | undefined;
  /**
   * Evaluate the current line against the unrewritten shadow and clear active
   * state. Returns `undefined` when the post-expiry tail has no hidden pattern
   * match or open construct; otherwise returns the fail-closed replacement.
   */
  readonly finishLine: (redactor: Pick<Redactor, "redactPrefix">) => ExpiryShadowOverride | undefined;
  /** Clear active state (e.g. on stream end). */
  readonly reset: () => void;
}

export const createPayloadExpiryGuard = (): PayloadExpiryGuard => {
  let rawTail: Uint8Array = EMPTY;
  let active: ActiveExpiryShadow | undefined;

  const evaluate = (
    redactor: Pick<Redactor, "redactPrefix">,
    final: boolean,
  ): ExpiryShadowOverride | undefined => {
    const current = active;
    if (current === undefined) return undefined;
    const shadow = `${current.beforeExpiry}${current.withheld}${current.afterExpiry}`;
    const shadowRedacted = redactor.redactPrefix(shadow);
    const open = findOpenSecretConstruct(shadowRedacted);
    const unterminatedUrl = !final && hasUnterminatedUrlUserinfo(shadow);
    const tailUnchanged =
      open === undefined &&
      !unterminatedUrl &&
      (current.afterExpiry.length === 0 || shadowRedacted.endsWith(current.afterExpiry));
    if (tailUnchanged) {
      active = final
        ? undefined
        : { beforeExpiry: "", withheld: compactUnmatchedShadow(shadow), afterExpiry: "" };
      return undefined;
    }
    if (final || open !== undefined) {
      active = undefined;
    } else if (unterminatedUrl) {
      active = { beforeExpiry: "", withheld: compactUnmatchedShadow(shadow), afterExpiry: "" };
    } else {
      const tail = unwrapUnquotedMemberSentinel(shadow, extractPieceContext(shadowRedacted));
      active = { beforeExpiry: "", withheld: tail, afterExpiry: "" };
    }
    const safeBefore = redactor.redactPrefix(current.beforeExpiry);
    const beforeOpen = findOpenSecretConstruct(safeBefore);
    const prefix = beforeOpen === undefined ? safeBefore : safeBefore.slice(0, beforeOpen.valueStart);
    return {
      line: `${prefix}${REDACTED}`,
      shadowRedacted,
      open,
    };
  };

  return {
    recordWrite: (rawBytes, retainedBytes) => {
      if (retainedBytes === 0) {
        rawTail = EMPTY;
        return;
      }
      const combined = concatBytes(rawTail, rawBytes);
      rawTail =
        combined.byteLength > retainedBytes
          ? combined.subarray(combined.byteLength - retainedBytes)
          : combined;
    },
    onExpire: (prefixBeforeExpiry, heldNewline) => {
      const withheld = utf8Decoder.decode(rawTail);
      if (heldNewline) {
        const lastNewline = withheld.lastIndexOf("\n");
        const nextLineWithheld = lastNewline >= 0 ? withheld.slice(lastNewline + 1) : "";
        active =
          nextLineWithheld.length > 0
            ? { beforeExpiry: "", withheld: nextLineWithheld, afterExpiry: "" }
            : undefined;
        return;
      }
      if (active === undefined) {
        active = { beforeExpiry: prefixBeforeExpiry, withheld, afterExpiry: "" };
      } else {
        active = {
          beforeExpiry: active.beforeExpiry,
          withheld: `${active.withheld}${active.afterExpiry}${withheld}`,
          afterExpiry: "",
        };
      }
    },
    appendAfterExpiry: (text) => {
      if (active !== undefined && text.length > 0) active.afterExpiry += text;
    },
    isActive: () => active !== undefined,
    evaluateFragment: (redactor) => evaluate(redactor, false),
    finishLine: (redactor) => evaluate(redactor, true),
    reset: () => {
      rawTail = EMPTY;
      active = undefined;
    },
  };
};
