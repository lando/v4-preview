import { type RedactionMatch, encodeUriComponent, isUsableExactRedactionValue } from "@lando/sdk/secrets";

/**
 * Line endings a raw value may carry. A value registered from a Landofile or
 * env file is usually LF, while the process that prints it may emit CRLF (or
 * the other way round), so both spellings must match the same secret.
 */
const lineEndingVariants = (value: string): readonly string[] => {
  if (!value.includes("\n")) return [value];
  const lf = value.replaceAll("\r\n", "\n");
  return [...new Set([value, lf, lf.replaceAll("\n", "\r\n")])];
};

/** Both output layers match the same usable raw values and UTF-8 encodings. */
export const expandRedactionValues = (
  values: Iterable<string>,
  match: RedactionMatch = "substring",
): string[] => {
  const expanded = new Set<string>();
  for (const value of values) {
    if (match === "whole-token" && !isUsableExactRedactionValue(value)) continue;
    for (const lineEndingVariant of lineEndingVariants(value)) {
      const base64 = Buffer.from(lineEndingVariant, "utf8").toString("base64");
      const base64url = base64.replaceAll("+", "-").replaceAll("/", "_");
      const variants = [
        lineEndingVariant,
        // URI encoding rejects lone surrogates; the raw and JSON forms remain matchable.
        ...(lineEndingVariant.isWellFormed() ? [encodeURIComponent(lineEndingVariant)] : []),
        encodeUriComponent(lineEndingVariant),
        JSON.stringify(lineEndingVariant).slice(1, -1),
        base64,
        base64.replace(/=+$/u, ""),
        base64url,
        base64url.replace(/=+$/u, ""),
      ];
      for (const variant of variants) {
        if (isUsableExactRedactionValue(variant)) expanded.add(variant);
      }
    }
  }
  return [...expanded];
};

/**
 * The longest substring value the matchers get. A matcher can compare up to this many characters at
 * each position and hold as many back from a stream, so an uncut value costs its length squared. Common
 * tokens and key lines are shorter, so they still match only whole.
 */
export const LONGEST_MATCHED_VALUE = 1024;

const splitsPair = (value: string, index: number): boolean =>
  /[\ud800-\udbff]/u.test(value.charAt(index - 1)) && /[\udc00-\udfff]/u.test(value.charAt(index));

/**
 * Cuts each longer value into pieces that mask all of it wherever it appears. Neighbors share a
 * character, so the matchers read their matches as one and write one sentinel. Cut an encoded form
 * itself, never its source: the base64 of a piece is not part of the base64 of the whole.
 */
export const cutLongValues = (values: Iterable<string>): string[] => {
  const cut = new Set<string>();
  for (const value of values) {
    const pieces: string[] = [];
    const last = value.length - LONGEST_MATCHED_VALUE;
    for (let start = 0; start < last; ) {
      const at = start + LONGEST_MATCHED_VALUE;
      const end = splitsPair(value, at) ? at + 1 : at;
      pieces.push(value.slice(start, end));
      start = splitsPair(value, end - 1) ? end - 2 : end - 1;
    }
    // The last piece is full length too: a short one could match unrelated text.
    pieces.push(value.slice(Math.max(0, splitsPair(value, last) ? last - 1 : last)));
    // The string matcher skips a blank or numeric piece, which would leave a gap.
    for (const piece of pieces.every(isUsableExactRedactionValue) ? pieces : [value]) cut.add(piece);
  }
  return [...cut];
};
