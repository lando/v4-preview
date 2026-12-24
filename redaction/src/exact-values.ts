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
