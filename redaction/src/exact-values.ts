import { type RedactionMatch, encodeUriComponent, isUsableExactRedactionValue } from "@lando/sdk/secrets";
import { looksLikeCredential } from "./heuristic-values.ts";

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

/**
 * A dotenv file or a JSON fragment stores a value with its escapes spelled out,
 * and the process that reads it prints the decoded text. That spelling is a
 * guess, so it has to look like a credential on its own.
 */
const jsonDecoded = (value: string): string | undefined => {
  if (!value.includes("\\")) return undefined;
  try {
    const decoded: unknown = JSON.parse(`"${value}"`);
    return typeof decoded === "string" && looksLikeCredential(decoded) ? decoded : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const baseSpellings = (value: string): readonly string[] => {
  const decoded = jsonDecoded(value);
  return [...lineEndingVariants(value), ...(decoded === undefined ? [] : lineEndingVariants(decoded))];
};

/** Both output layers match the same usable raw values and UTF-8 encodings. */
export const expandRedactionValues = (
  values: Iterable<string>,
  match: RedactionMatch = "substring",
): string[] => {
  const expanded = new Set<string>();
  for (const value of values) {
    if (match === "whole-token" && !isUsableExactRedactionValue(value)) continue;
    for (const spelling of baseSpellings(value)) {
      const base64 = Buffer.from(spelling, "utf8").toString("base64");
      const base64url = base64.replaceAll("+", "-").replaceAll("/", "_");
      const variants = [
        spelling,
        // URI encoding rejects lone surrogates; the raw and JSON forms remain matchable.
        ...(spelling.isWellFormed() ? [encodeURIComponent(spelling)] : []),
        encodeUriComponent(spelling),
        JSON.stringify(spelling).slice(1, -1),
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
 * The nearest place after `floor` and at or before `index` where a piece can start. A stream holds back
 * output that could start a piece, so one that started at or just before a line break would hold back
 * the end of ordinary lines. Lines too short for that only keep a piece from starting with a blank.
 */
const pieceStart = (value: string, index: number, floor: number): number | undefined => {
  for (const clear of [8, 1])
    for (let start = index; start > floor; start -= 1)
      if (!splitsPair(value, start) && !/^\s|[\r\n]/u.test(value.slice(start, start + clear))) return start;
  return undefined;
};

/** Undefined when a blank run is too long to cut, or a piece is one the string matcher would skip. */
const piecesOf = (value: string): readonly string[] | undefined => {
  const last = value.length - LONGEST_MATCHED_VALUE;
  if (last <= 0) return undefined;
  const pieces: string[] = [];
  let start = 0;
  while (start < last) {
    const at = start + LONGEST_MATCHED_VALUE;
    const end = splitsPair(value, at) ? at + 1 : at;
    pieces.push(value.slice(start, end));
    // The last piece is full length too: a short one could match unrelated text.
    const next = pieceStart(value, Math.min(end - 1, last), start);
    if (next === undefined) return undefined;
    start = next;
    if (end - 1 >= last) break;
  }
  pieces.push(value.slice(start));
  return pieces.every(isUsableExactRedactionValue) ? pieces : undefined;
};

/**
 * Cuts each longer value into pieces that mask all of it wherever it appears. Neighbors share a
 * character, so the matchers read their matches as one and write one sentinel. Cut an encoded form
 * itself, never its source: the base64 of a piece is not part of the base64 of the whole.
 */
export const cutLongValues = (values: Iterable<string>): string[] => {
  const cut = new Set<string>();
  for (const value of values) for (const piece of piecesOf(value) ?? [value]) cut.add(piece);
  return [...cut];
};
