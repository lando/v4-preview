/**
 * The per-stream output pipeline built on the line hold.
 *
 * {@link redactLineSequence} redacts lines that arrive already split, keeping
 * each released line at its input position; {@link redactLineText} redacts text
 * that already holds whole lines; and {@link createOutputLineRedactor}
 * composes the whole per-stream pipeline (value layer, framing, line-stream)
 * for raw process bytes. The value layer runs over the joined stream first, so
 * a registered value split across chunks or lines stays masked before the
 * pattern layer or the hold sees it.
 */
import { type FramedLine, makeLineFramer } from "@lando/sdk/log-follow";
import { type Redactor, type TieredRedactionValues, createPayloadRedactor } from "@lando/sdk/secrets";
import { type LineStreamRedactorOptions, createLineStreamRedactor } from "./line-hold.ts";
import { createLineProvenance } from "./line-provenance.ts";
import {
  type ExpiryShadowOverride,
  applyExpiryOverrideToLineHold,
  createPayloadExpiryGuard,
} from "./payload-expiry-guard.ts";

export * from "./line-hold.ts";

/** The value layer over whole text, so a registered value split across lines stays masked. */
const valueSafeText = (scope: OutputRedactionScope, text: string): string => {
  const payload = createPayloadRedactor(scope.payloadValues);
  const decoder = new TextDecoder();
  return (
    decoder.decode(payload.write(new TextEncoder().encode(text)), { stream: true }) +
    decoder.decode(payload.flush())
  );
};

/**
 * Redact lines that arrive already split, as one stream in order. The value
 * layer runs over the joined lines first, then the line-stream. Entry `i` of the
 * result is the safe text published at line `i`'s position, or `undefined` when
 * redaction absorbed line `i` into the line released before it. Both held
 * pattern blocks and registered values retain the first contributing record's
 * position; later surviving lines keep their own.
 */
export const redactLineSequence = (
  scope: OutputRedactionScope,
  lines: readonly string[],
  options?: LineStreamRedactorOptions,
): ReadonlyArray<string | undefined> => {
  if (lines.length === 0) return [];
  const provenance = createLineProvenance();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const payload = createPayloadRedactor(scope.payloadValues, provenance.observeSpan);
  const input = encoder.encode(lines.join("\n"));
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    let end = input.length;
    if (index < lines.length - 1) {
      end = input.indexOf(10, offset) + 1;
      for (let newline = line.indexOf("\n"); newline >= 0; newline = line.indexOf("\n", newline + 1)) {
        end = input.indexOf(10, end) + 1;
      }
    }
    provenance.register(end - offset, index);
    offset = end;
  }
  const safeWrite = payload.write(input);
  const sources = provenance.observeOutput(safeWrite);
  const safeFlush = payload.flush();
  sources.push(...provenance.observeOutput(safeFlush), provenance.finishLine());
  const valueSafe = (decoder.decode(safeWrite, { stream: true }) + decoder.decode(safeFlush)).split("\n");
  const releasedSources: Array<number | undefined> = [];
  const stream = createLineStreamRedactor(scope.redactor, {
    ...options,
    onReleaseSource: (source) => releasedSources.push(source),
  });
  const result: Array<string | undefined> = Array.from({ length: lines.length });
  const place = (released: readonly string[]): void => {
    released.forEach((text, index) => {
      const source = releasedSources[index];
      if (source === undefined) return;
      const previous = result[source];
      result[source] = previous === undefined ? text : `${previous}\n${text}`;
    });
    releasedSources.length = 0;
  };
  valueSafe.forEach((line, index) => {
    place(stream.push(line, { source: sources[index] }));
  });
  place(stream.flush());
  return result;
};

/**
 * Redact text that already holds whole lines, such as a rendered command
 * result: the value layer runs over the whole text first, then the lines pass
 * the line-stream.
 */
export const redactLineText = (scope: OutputRedactionScope, text: string): string => {
  const lines = createLineStreamRedactor(scope.redactor);
  const safe = valueSafeText(scope, text)
    .split("\n")
    .flatMap((line) => lines.push(line));
  return [...safe, ...lines.flush()].join("\n");
};

/** The two redaction layers one process-output stream needs. */
export interface OutputRedactionScope {
  /** The canonical `secrets` pattern redactor and its streaming prefix form. */
  readonly redactor: Pick<Redactor, "redactString" | "redactPrefix">;
  /** The exact values, read before every write so later registrations apply. */
  readonly payloadValues: () => Iterable<string> | TieredRedactionValues;
}

/** Framing bound for callers whose records are already bounded by their producer. */
interface OutputLineRedactorOptions extends LineStreamRedactorOptions {
  /**
   * Bytes one framed line may retain before the framer marks it truncated.
   * A live records channel receives lines its producer already bounded, so it
   * raises this to avoid truncating a legitimate long record a second time.
   */
  readonly maxLineBytes?: number;
}

export interface OutputLineRedactor {
  /** Feed raw bytes; returns the lines that are safe to publish now. */
  readonly write: (bytes: Uint8Array, source?: number) => readonly string[];
  /** End the stream, releasing everything still held. */
  readonly end: () => readonly string[];
  /** Earliest deadline of either layer, or `undefined` when nothing is held. */
  readonly deadline: () => number | undefined;
  /**
   * Release an expired hold fail-closed. Commits a withheld value-layer prefix
   * as masked; when that prefix held the line's newline, the framer's partial
   * line is released as a line. A producer's own partial line is never released.
   */
  readonly expire: () => readonly string[];
  /** Bytes retained by the value layer and the line hold, for sink accounting. */
  readonly retainedBytes: () => number;
}

/**
 * Redact one raw output stream: the value layer runs over the bytes before
 * framing, so a registered value split across chunks or lines stays masked,
 * then each framed line enters the line-stream. A line the framer truncated
 * releases its held block fail-closed, because its closer may be gone.
 */
export const createOutputLineRedactor = (
  scope: OutputRedactionScope,
  options?: OutputLineRedactorOptions,
): OutputLineRedactor => {
  const provenance = options?.onReleaseSource === undefined ? undefined : createLineProvenance();
  const payload = createPayloadRedactor(scope.payloadValues, provenance?.observeSpan);
  const framer = makeLineFramer(options?.maxLineBytes);
  const releasedSources: Array<number | undefined> = [];
  const lines = createLineStreamRedactor(scope.redactor, {
    ...options,
    ...(provenance === undefined ? {} : { onReleaseSource: (source) => releasedSources.push(source) }),
  });
  const publishSources = (): void => {
    for (const source of releasedSources) options?.onReleaseSource?.(source);
    releasedSources.length = 0;
  };
  const expiryGuard = createPayloadExpiryGuard();
  const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const timeBound = options?.timeBound;
  // Set by the write that first left the value layer holding a possible prefix.
  let payloadHoldStart: number | undefined;
  // Safe prefix of the currently buffered partial line before any newline (capped for shadow checks).
  let currentLinePrefix = "";

  const MAX_LINE_PREFIX = 4096;
  const updatePrefixFromBytes = (bytes: Uint8Array): void => {
    if (bytes.length === 0) return;
    const text = textDecoder.decode(bytes, { stream: true });
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline >= 0) {
      currentLinePrefix = text.slice(lastNewline + 1);
    } else {
      currentLinePrefix += text;
    }
    if (currentLinePrefix.length > MAX_LINE_PREFIX) {
      currentLinePrefix = currentLinePrefix.slice(currentLinePrefix.length - MAX_LINE_PREFIX);
    }
  };

  const now = (): number | undefined => timeBound?.now();
  const payloadDeadline = (): number | undefined =>
    payloadHoldStart === undefined || timeBound === undefined
      ? undefined
      : payloadHoldStart + timeBound.maxHeldMillis;
  const refreshPayloadHold = (): void => {
    if (!payload.holdsPending()) {
      payloadHoldStart = undefined;
      return;
    }
    payloadHoldStart ??= now();
  };
  const earliest = (left: number | undefined, right: number | undefined): number | undefined =>
    left === undefined ? right : right === undefined ? left : Math.min(left, right);
  const release = (
    framed: readonly FramedLine[],
    heldSince?: number,
    sources?: readonly (number | undefined)[],
  ): string[] =>
    framed.flatMap((line, index) =>
      lines.push(line.text, {
        truncated: line.truncated,
        source: sources?.[index],
        ...(heldSince === undefined ? {} : { heldSince }),
      }),
    );
  const releaseOverride = (
    override: ExpiryShadowOverride,
    consume: () => boolean,
    source: number | undefined,
  ): readonly string[] => {
    const before = releasedSources.length;
    const wasSuppressing = lines.suppressing();
    const out = applyExpiryOverrideToLineHold(lines, override, consume, (line) => {
      releasedSources.push(source);
      return line;
    });
    if (wasSuppressing) {
      // The override replaces any released suppression remainder with one sentinel.
      releasedSources.length = before;
      if (out.length > 0) releasedSources.push(source);
    }
    return out;
  };
  const releasePostWrite = (safeBytes: Uint8Array, heldSince?: number): string[] => {
    const sources = provenance?.observeOutput(safeBytes);
    if (!expiryGuard.isActive()) {
      updatePrefixFromBytes(safeBytes);
      return release(framer.feed(safeBytes), heldSince, sources);
    }
    const decoded = textDecoder.decode(safeBytes, { stream: true });
    const newline = decoded.indexOf("\n");
    if (newline < 0) {
      expiryGuard.appendAfterExpiry(decoded);
      return release(framer.feed(safeBytes), heldSince, sources);
    }
    expiryGuard.appendAfterExpiry(decoded.slice(0, newline));
    const override = expiryGuard.finishLine(scope.redactor, lines);
    const lastNewline = decoded.lastIndexOf("\n");
    currentLinePrefix = decoded.slice(lastNewline + 1);
    if (currentLinePrefix.length > MAX_LINE_PREFIX) {
      currentLinePrefix = currentLinePrefix.slice(currentLinePrefix.length - MAX_LINE_PREFIX);
    }
    const framed = framer.feed(safeBytes);
    if (override === undefined || framed.length === 0) return release(framed, heldSince, sources);
    const first = framed[0];
    const out = [
      ...releaseOverride(
        override,
        () => first !== undefined && release([first], heldSince, sources).length > 0,
        sources?.[0],
      ),
    ];
    if (framed.length > 1) out.push(...release(framed.slice(1), heldSince, sources?.slice(1)));
    return out;
  };
  const deadline = (): number | undefined => earliest(lines.deadline(), payloadDeadline());
  const expire = (): readonly string[] => {
    const nowMs = now();
    if (nowMs === undefined) return [];
    const released: string[] = [];
    const payloadDue = payloadDeadline();
    if (payloadDue !== undefined && nowMs >= payloadDue) {
      // The bytes this expiry commits arrived when the payload hold began, so
      // a line-stream hold they open keeps that start instead of a new window.
      const heldSince = payloadHoldStart;
      const expiry = payload.expire();
      if (expiry.bytes.length > 0) {
        expiryGuard.onExpire(currentLinePrefix, expiry.heldNewline);
        if (expiry.heldNewline) currentLinePrefix = "";
        released.push(
          ...release(framer.feed(expiry.bytes), heldSince, provenance?.observeOutput(expiry.bytes)),
        );
        if (expiry.heldNewline)
          released.push(...release(framer.flush(), heldSince, [provenance?.finishLine()]));
      }
      payloadHoldStart = payload.holdsPending() ? nowMs : undefined;
    }
    const lineDue = lines.deadline();
    if (lineDue !== undefined && nowMs >= lineDue) released.push(...lines.expire());
    publishSources();
    return released;
  };
  return {
    write: (bytes, source) => {
      const deadlineMs = deadline();
      const nowMs = now();
      // A write after the deadline fails the expired hold closed first, so a
      // possible registered-value prefix is never released raw.
      const released =
        deadlineMs !== undefined && nowMs !== undefined && nowMs >= deadlineMs ? [...expire()] : [];
      // A payload prefix resolved by this write arrived when that hold began,
      // so a line hold its bytes open keeps the same start instead of buying a
      // second full window.
      const heldSince = payloadHoldStart;
      provenance?.register(bytes.length, source);
      const safeBytes = payload.write(bytes);
      expiryGuard.recordWrite(bytes, payload.retainedBytes());
      released.push(...releasePostWrite(safeBytes, heldSince));
      provenance?.discardCommitted(payload.retainedBytes());
      refreshPayloadHold();
      publishSources();
      return released;
    },
    end: () => {
      const safeFlush = payload.flush();
      const released = [...releasePostWrite(safeFlush)];
      const remaining = framer.flush();
      const sources = [provenance?.finishLine()];
      if (remaining.length > 0 && expiryGuard.isActive()) {
        const override = expiryGuard.finishLine(scope.redactor, lines);
        if (override !== undefined) {
          released.push(
            ...releaseOverride(override, () => release(remaining, undefined, sources).length > 0, sources[0]),
          );
        } else {
          released.push(...release(remaining, undefined, sources));
        }
      } else {
        released.push(...release(remaining, undefined, sources));
      }
      released.push(...lines.flush());
      expiryGuard.reset();
      currentLinePrefix = "";
      refreshPayloadHold();
      publishSources();
      return released;
    },
    deadline,
    expire,
    retainedBytes: () => payload.retainedBytes() + lines.retainedBytes(),
  };
};
