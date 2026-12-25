/** Masked ranges of one text: rendering, narrowing, and joining two readings of it. */
import type { BoundedSpan as SecretSpan } from "./bounded-redaction.ts";
import { SENTINEL } from "./secret-lexeme.ts";

export type { SecretSpan };
export type TextRange = Pick<SecretSpan, "start" | "end">;

export const renderSecretSpans = (text: string, spans: readonly SecretSpan[]): string => {
  if (spans.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) parts.push(text.slice(cursor, span.start));
    parts.push(span.replacement);
    cursor = span.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
};

/**
 * Drop what a replacement keeps from the source around its sentinel, such as a
 * value's own quotes, so a mapped span rewrites only the secret itself. Returns
 * `undefined` when the source is masked already.
 */
export const narrowSpan = (text: string, span: SecretSpan): SecretSpan | undefined => {
  const { replacement } = span;
  const first = replacement.indexOf(SENTINEL);
  if (first === -1) return text.slice(span.start, span.end) === replacement ? undefined : span;
  const kept = replacement.length - (replacement.lastIndexOf(SENTINEL) + SENTINEL.length);
  let head = 0;
  while (
    head < first &&
    span.start + head < span.end &&
    text.charCodeAt(span.start + head) === replacement.charCodeAt(head)
  )
    head += 1;
  let tail = 0;
  while (
    tail < kept &&
    span.end - tail > span.start + head &&
    text.charCodeAt(span.end - tail - 1) === replacement.charCodeAt(replacement.length - tail - 1)
  )
    tail += 1;
  const start = span.start + head;
  const end = span.end - tail;
  const masked = replacement.slice(head, replacement.length - tail);
  return text.slice(start, end) === masked ? undefined : { start, end, replacement: masked };
};

/**
 * Join overlapping spans of several readings, so every byte any reading masks
 * stays masked. A span that covers the whole overlap keeps its replacement;
 * `spans` lists the reading to prefer first.
 */
export const mergeSecretSpans = (spans: readonly SecretSpan[]): readonly SecretSpan[] => {
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  const merged: SecretSpan[] = [];
  for (const span of ordered) {
    const last = merged.at(-1);
    if (last === undefined || span.start >= last.end) {
      merged.push(span);
      continue;
    }
    if (span.end <= last.end) continue;
    merged[merged.length - 1] =
      span.start === last.start ? span : { start: last.start, end: span.end, replacement: SENTINEL };
  }
  return merged;
};

/** The spans of `added` that reach outside every one of the ordered, disjoint ranges of `floor`. */
export const uncoveredSpans = (
  floor: readonly TextRange[],
  added: readonly SecretSpan[],
): readonly SecretSpan[] => {
  if (added.length === 0) return added;
  const ordered = [...added].sort((left, right) => left.start - right.start);
  let index = 0;
  return ordered.filter((span) => {
    while (index < floor.length && (floor[index]?.end ?? 0) <= span.start) index += 1;
    const cover = floor[index];
    return cover === undefined || cover.start > span.start || cover.end < span.end;
  });
};
