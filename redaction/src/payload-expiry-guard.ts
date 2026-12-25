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
 * emitted: if the shadow reveals a pattern match, open construct, or
 * unterminated URL userinfo touching the post-expiry tail, the line fails
 * closed to `[redacted]` and hands any open multiline construct to the line
 * hold's continuation suppressor.
 */
import {
  type OpenSecretConstruct,
  REDACTED,
  type Redactor,
  findOpenSecretConstruct,
} from "@lando/sdk/secrets";
import type { LineStreamRedactor } from "./line-hold.ts";
import { hasUnterminatedUrlUserinfoText } from "./url-authority.ts";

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

/**
 * Apply an expiry-shadow override to an active {@link LineStreamRedactor}
 * without ever bypassing an active continuation suppression. Used by both
 * `createOutputLineRedactor` and `createBytesChannel` so both live pipelines
 * enforce identical suppression and fail-closed handoff semantics.
 */
export const applyExpiryOverrideToLineHold = (
  lineHold: LineStreamRedactor,
  override: ExpiryShadowOverride,
  consumeSuppressed: () => boolean,
  formatOverrideLine: (line: string) => string = (line) => line,
): readonly string[] => {
  if (lineHold.suppressing()) {
    const releasedAny = consumeSuppressed();
    const endedPriorSuppression = !lineHold.suppressing();
    // If closing the earlier suppression started a new hold in `lineHold` from
    // post-expiry text whose key was rewritten, flush and discard that unmasked
    // block fail-closed, then overwrite any suppression `flush()` armed from
    // the rewritten text with the unrewritten shadow's open construct.
    const newlyHeld = endedPriorSuppression ? lineHold.flush().length > 0 : false;
    if (endedPriorSuppression && override.open !== undefined) {
      lineHold.beginSuppression(override.shadowRedacted, override.open);
    }
    return releasedAny || newlyHeld ? [REDACTED] : [];
  }
  const flushed = lineHold.flush();
  const safeLine = formatOverrideLine(override.line);
  if (override.open !== undefined) lineHold.beginSuppression(override.shadowRedacted, override.open);
  return [...flushed, safeLine];
};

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
   * active for the remainder of the line.
   */
  readonly evaluateFragment: (
    redactor: Pick<Redactor, "redactPrefix">,
    lineHold?: Pick<LineStreamRedactor, "suppressing" | "afterSuppression">,
  ) => ExpiryShadowOverride | undefined;
  /**
   * Evaluate the current line against the unrewritten shadow and clear active
   * state. Returns `undefined` when the post-expiry tail has no hidden pattern
   * match or open construct; otherwise returns the fail-closed replacement.
   */
  readonly finishLine: (
    redactor: Pick<Redactor, "redactPrefix">,
    lineHold?: Pick<LineStreamRedactor, "suppressing" | "afterSuppression">,
  ) => ExpiryShadowOverride | undefined;
  /** Clear active state (e.g. on stream end). */
  readonly reset: () => void;
}

export const createPayloadExpiryGuard = (): PayloadExpiryGuard => {
  let rawTail: Uint8Array = EMPTY;
  let active: ActiveExpiryShadow | undefined;

  const evaluate = (
    redactor: Pick<Redactor, "redactPrefix">,
    final: boolean,
    lineHold?: Pick<LineStreamRedactor, "suppressing" | "afterSuppression">,
  ): ExpiryShadowOverride | undefined => {
    const current = active;
    if (current === undefined) return undefined;
    const rawShadow = `${current.beforeExpiry}${current.withheld}${current.afterExpiry}`;
    // When a suppression closer appears inside `rawShadow`, scan only the
    // post-closer remainder so that closing quote cannot confuse enclosing-quote
    // detection. When no closer appears in `rawShadow` (either suppression stays
    // active, or the real closer fell before a bounded `beforeExpiry` prefix),
    // still evaluate `rawShadow`: if suppression truly stays active,
    // `applyExpiryOverrideToLineHold` drops the line anyway; if the real line
    // closed earlier, the override still fails closed instead of leaking.
    const shadow =
      (lineHold?.suppressing() === true
        ? lineHold.afterSuppression(rawShadow, final ? "line" : "fragment")
        : undefined) ?? rawShadow;
    const shadowRedacted = redactor.redactPrefix(shadow);
    const open = findOpenSecretConstruct(shadowRedacted);
    const unterminatedUrl = !final && hasUnterminatedUrlUserinfoText(shadow);
    const effectiveTail =
      shadow.length < current.afterExpiry.length
        ? current.afterExpiry.slice(current.afterExpiry.length - shadow.length)
        : current.afterExpiry;
    const tailUnchanged =
      open === undefined &&
      !unterminatedUrl &&
      (effectiveTail.length === 0 || shadowRedacted.endsWith(effectiveTail));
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
    evaluateFragment: (redactor, lineHold) => evaluate(redactor, false, lineHold),
    finishLine: (redactor, lineHold) => evaluate(redactor, true, lineHold),
    reset: () => {
      rawTail = EMPTY;
      active = undefined;
    },
  };
};
