import type { BoundText, SecretFileSource } from "@lando/sdk/schema";

/** Text to mask wherever it appears, and text to mask only as a whole word. */
export interface SecretFileRedaction {
  readonly substring: readonly string[];
  readonly wholeToken: readonly string[];
}

/** The literal matcher allocates per byte of each value, so one file registers at most this much text. */
const FILE_TEXT_LIMIT = 16 * 1024;
const SUBSTRING_MIN = 16;
const TOKEN_MIN = 8;
const PEM_BOUNDARY = /^-----(?:BEGIN|END) .+-----$/u;

type Part = BoundText["parts"][number];

/**
 * The text's literal runs, and for each gap between two of them whether a reference in it was
 * URI-encoded. Neighboring references share one gap, because nothing shows where one ends.
 */
const literalRuns = (parts: readonly Part[]) => {
  const literals: string[] = [""];
  const encoded: boolean[] = [];
  let afterReference = false;
  for (const part of parts) {
    if (typeof part !== "string") {
      if (!afterReference) {
        literals.push("");
        encoded.push(false);
      }
      if (part.encoding === "uri-component") encoded[encoded.length - 1] = true;
      afterReference = true;
    } else if (part !== "") {
      literals[literals.length - 1] += part;
      afterReference = false;
    }
  }
  return { literals, encoded };
};

/** The text of each gap, with every literal as far left or as far right as it fits. */
const alignFrom = (literals: readonly string[], text: string, end: "first" | "last") => {
  const head = literals[0] ?? "";
  const tail = literals.at(-1) ?? "";
  if (literals.length < 2 || text.length < head.length + tail.length) return undefined;
  if (!text.startsWith(head) || !text.endsWith(tail)) return undefined;
  const middle = literals.slice(1, -1);
  const secrets: string[] = [];
  let rest = text.slice(head.length, text.length - tail.length);
  for (const literal of end === "first" ? middle : middle.toReversed()) {
    const at = end === "first" ? rest.indexOf(literal) : rest.lastIndexOf(literal);
    if (at === -1) return undefined;
    secrets.push(end === "first" ? rest.slice(0, at) : rest.slice(at + literal.length));
    rest = end === "first" ? rest.slice(at + literal.length) : rest.slice(0, at);
  }
  secrets.push(rest);
  return end === "first" ? secrets : secrets.reverse();
};

/** Whether the one literal between two gaps also fits between its leftmost and rightmost place. */
const hasMiddleReading = (literal: string, first: readonly string[], last: readonly string[]) => {
  const between = first[0]?.length ?? 0;
  const body = first.join(literal);
  return body.indexOf(literal, between + 1) < (last[0]?.length ?? 0);
};

const decodeUriComponent = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    // A raw neighbor can hold a bare percent sign, so the gap is not encoded text as a whole.
    return undefined;
  }
};

/**
 * Finds the secret parts of composed text from its plan's literal parts, so output that prints one
 * alone is still masked. A part that was URI-encoded is returned decoded as well. A secret that itself
 * contains a literal can align more than one way: two readings are both returned. With more, some
 * secret would be missing, so `undefined` says the text cannot be aligned, as it does for other text.
 */
export const alignBoundText = (parts: readonly Part[], text: string): readonly string[] | undefined => {
  const { literals, encoded } = literalRuns(parts);
  const first = alignFrom(literals, text, "first");
  const last = alignFrom(literals, text, "last");
  if (first === undefined || last === undefined) return undefined;
  if (first.some((secret, index) => secret !== last[index])) {
    const [, literal = "", ...more] = literals.slice(0, -1);
    if (more.length > 0 || hasMiddleReading(literal, first, last)) return undefined;
  }
  const secrets = [first, last].flatMap((reading) =>
    reading.flatMap((secret, index) => [
      secret,
      ...(encoded[index] === true ? [decodeUriComponent(secret) ?? secret] : []),
    ]),
  );
  return [...new Set(secrets)].filter((secret) => secret !== "");
};

const decodeText = (content: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    // Bytes that are not text cannot appear in text output, so there is nothing to register.
    return undefined;
  }
};

const fileText = (raw: string): SecretFileRedaction => {
  const text = raw.trim();
  if (!/[\r\n]/u.test(text)) {
    const value = text.slice(0, FILE_TEXT_LIMIT);
    return value.length >= SUBSTRING_MIN
      ? { substring: [value], wholeToken: [] }
      : { substring: [], wholeToken: value === "" ? [] : [value] };
  }
  const substring: string[] = [];
  const wholeToken: string[] = [];
  let budget = FILE_TEXT_LIMIT;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    const value = line.trim();
    if (value.length < TOKEN_MIN || PEM_BOUNDARY.test(value)) continue;
    if (value.length > budget) break;
    budget -= value.length;
    (value.length >= SUBSTRING_MIN ? substring : wholeToken).push(value);
  }
  return { substring, wholeToken };
};

/** A store secret masks everywhere it appears, as it does in the environment; a long one masks per line. */
const referenceText = (raw: string): SecretFileRedaction => {
  const text = raw.trim();
  return /[\r\n]/u.test(text)
    ? fileText(text)
    : { substring: text === "" ? [] : [text.slice(0, FILE_TEXT_LIMIT)], wholeToken: [] };
};

const combined = (values: readonly SecretFileRedaction[]): SecretFileRedaction => ({
  substring: values.flatMap(({ substring }) => substring),
  wholeToken: values.flatMap(({ wholeToken }) => wholeToken),
});

/** What to register for text composed in the plan: its secret parts, or all of it by shape. */
export const boundTextRedaction = (parts: readonly Part[], text: string): SecretFileRedaction => {
  const secrets = alignBoundText(parts, text);
  return secrets === undefined ? fileText(text) : combined(secrets.map(referenceText));
};

/**
 * What to register for a secret file's content. Text composed in the plan gives up only its secret
 * parts; a host file or variable is all secret, tiered so a short or common line masks whole tokens
 * instead of every substring. Content with no known source is judged the same way, because nothing
 * says which part of it is secret. Content that is not UTF-8 text yields nothing.
 */
export const secretFileRedaction = (
  source: SecretFileSource | undefined,
  content: Uint8Array,
): SecretFileRedaction => {
  const text = decodeText(content);
  if (text === undefined) return { substring: [], wholeToken: [] };
  if (source?.kind !== "value") return fileText(text);
  return source.value._tag === "SecretRef"
    ? referenceText(text)
    : boundTextRedaction(source.value.parts, text);
};
