import type { BoundText, SecretFileSource, SecretRef } from "@lando/sdk/schema";
import { isPublicDefaultCredential, isUsableExactRedactionValue } from "@lando/sdk/secrets";

/** Text to mask wherever it appears, and text to mask only as a whole word. */
export interface SecretFileRedaction {
  readonly substring: readonly string[];
  readonly wholeToken: readonly string[];
}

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
    // The read limit can cut a file inside its last character; streaming leaves out only that character.
    return new TextDecoder("utf-8", { fatal: true }).decode(content, { stream: true });
  } catch {
    // Bytes that are not text cannot appear in text output, so there is nothing to register.
    return undefined;
  }
};

/** Registers every line, however large the file is: a delivered file is at most `SECRET_FILE_MAX_BYTES`. */
export const fileText = (raw: string): SecretFileRedaction => {
  const text = raw.trim();
  if (!/[\r\n]/u.test(text)) {
    return text.length >= SUBSTRING_MIN
      ? { substring: [text], wholeToken: [] }
      : { substring: [], wholeToken: text === "" ? [] : [text] };
  }
  const lines = [...new Set(text.split(/\r\n|\r|\n/u).map((line) => line.trim()))].filter(
    (line) => line.length >= TOKEN_MIN && !PEM_BOUNDARY.test(line),
  );
  return {
    substring: lines.filter((line) => line.length >= SUBSTRING_MIN),
    wholeToken: lines.filter((line) => line.length < SUBSTRING_MIN),
  };
};

export const combined = (values: readonly SecretFileRedaction[]): SecretFileRedaction => ({
  substring: values.flatMap(({ substring }) => substring),
  wholeToken: values.flatMap(({ wholeToken }) => wholeToken),
});

// Starts at the colon: matching the scheme first takes quadratic time on a long run of letters.
const AUTHORITY_USERINFO = /(?<=[a-z\d+.-]):\/\/([^\s/?#]*)@/giu;

/**
 * The password in each URL of the text, as written and decoded: a program can print it without the
 * URL around it. A name with no password can be a token, unless it is as short as `git`.
 */
const urlPasswords = (
  text: string,
  isSecret: (written: string) => boolean = () => true,
): SecretFileRedaction =>
  combined(
    [...text.matchAll(AUTHORITY_USERINFO)].flatMap(([, userinfo = ""]) => {
      const colon = userinfo.indexOf(":");
      const [name, password] =
        colon === -1 ? [userinfo, ""] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
      const secret = password !== "" ? password : name.length < TOKEN_MIN ? "" : name;
      if (!isSecret(secret)) return [];
      return [...new Set([secret, decodeUriComponent(secret) ?? secret])]
        .filter((value) => isUsableExactRedactionValue(value) && !isPublicDefaultCredential(value))
        .map(fileText);
    }),
  );

/**
 * A store secret masks everywhere it appears. One with several lines masks per line, and one that is a
 * URL gives up its password too, because a program can print either alone.
 */
export const referenceText = (raw: string): SecretFileRedaction => {
  const text = raw.trim();
  return combined([
    /[\r\n]/u.test(text) ? fileText(text) : { substring: text === "" ? [] : [text], wholeToken: [] },
    urlPasswords(text),
  ]);
};

/** All of a text that nothing splits into secret and public parts. */
const undividedText = (text: string): SecretFileRedaction => combined([fileText(text), urlPasswords(text)]);

/** What to register for text composed in the plan: its secret parts, or all of it by shape. */
const boundTextRedaction = (parts: readonly Part[], text: string): SecretFileRedaction => {
  const secrets = alignBoundText(parts, text);
  if (secrets === undefined) return undividedText(text);
  // A reference can supply a password without the start of its URL. One the plan holds is public.
  // In a URL it follows a colon, or the slashes when it is the user name.
  const supplied = (password: string) =>
    secrets.some((secret) => [":", "/"].some((before) => `:${secret}@`.includes(`${before}${password}@`)));
  return combined([...secrets.map(referenceText), urlPasswords(text, supplied)]);
};

/** What to register for text that a secret store supplied, whole or in part. */
export const storeTextRedaction = (value: SecretRef | BoundText, text: string): SecretFileRedaction =>
  value._tag === "SecretRef" ? referenceText(text) : boundTextRedaction(value.parts, text);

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
  return source?.kind === "value" ? storeTextRedaction(source.value, text) : undividedText(text);
};
