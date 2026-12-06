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

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left);
  out.set(right, left.byteLength);
  return out;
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
    finishLine: (redactor) => {
      const current = active;
      active = undefined;
      if (current === undefined) return undefined;
      const shadow = `${current.beforeExpiry}${current.withheld}${current.afterExpiry}`;
      const shadowRedacted = redactor.redactPrefix(shadow);
      const open = findOpenSecretConstruct(shadowRedacted);
      const tailUnchanged =
        open === undefined &&
        (current.afterExpiry.length === 0 || shadowRedacted.endsWith(current.afterExpiry));
      if (tailUnchanged) return undefined;
      const safeBefore = redactor.redactPrefix(current.beforeExpiry);
      const beforeOpen = findOpenSecretConstruct(safeBefore);
      const prefix = beforeOpen === undefined ? safeBefore : safeBefore.slice(0, beforeOpen.valueStart);
      return {
        line: `${prefix}${REDACTED}`,
        shadowRedacted,
        open,
      };
    },
    reset: () => {
      rawTail = EMPTY;
      active = undefined;
    },
  };
};
