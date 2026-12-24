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

/** Literal runs of the text and whether a reference sits between neighbors, in order. */
const literalRuns = (parts: readonly Part[]) => {
  const literals: string[] = [""];
  let afterReference = false;
  for (const part of parts) {
    if (typeof part !== "string") {
      if (!afterReference) literals.push("");
      afterReference = true;
    } else if (part !== "") {
      literals[literals.length - 1] += part;
      afterReference = false;
    }
  }
  return literals;
};

const alignFrom = (literals: readonly string[], text: string, end: "first" | "last") => {
  const head = literals[0] ?? "";
  const tail = literals.at(-1) ?? "";
  if (literals.length < 2 || text.length < head.length + tail.length) return undefined;
  if (!text.startsWith(head) || !text.endsWith(tail)) return undefined;
  const body = text.slice(head.length, text.length - tail.length);
  const middle = literals.slice(1, -1);
  const secrets: string[] = [];
  let rest = body;
  for (const literal of end === "first" ? middle : middle.toReversed()) {
    const at = end === "first" ? rest.indexOf(literal) : rest.lastIndexOf(literal);
    if (at === -1) return undefined;
    secrets.push(end === "first" ? rest.slice(0, at) : rest.slice(at + literal.length));
    rest = end === "first" ? rest.slice(at + literal.length) : rest.slice(0, at);
  }
  return [...secrets, rest];
};

/**
 * Finds the secret parts of composed text from its plan's literal parts, so output that prints one
 * alone is still masked. A secret that itself contains a literal can align more than one way; the
 * earliest and the latest alignment are both returned. `undefined` means the text does not match.
 */
export const alignBoundText = (parts: readonly Part[], text: string): readonly string[] | undefined => {
  const literals = literalRuns(parts);
  const first = alignFrom(literals, text, "first");
  const last = alignFrom(literals, text, "last");
  if (first === undefined || last === undefined) return undefined;
  return [...new Set([...first, ...last])].filter((secret) => secret !== "");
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

const secretParts = (value: Extract<SecretFileSource, { readonly kind: "value" }>["value"], text: string) =>
  value._tag === "SecretRef" ? [text] : alignBoundText(value.parts, text);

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
  const parts = source?.kind === "value" ? secretParts(source.value, text) : undefined;
  const values = parts === undefined ? [fileText(text)] : parts.map(referenceText);
  return {
    substring: values.flatMap(({ substring }) => substring),
    wholeToken: values.flatMap(({ wholeToken }) => wholeToken),
  };
};
