export const startsWithBlockKeyword = (value: string): boolean =>
  /^\s*(?:if|else|for|in|end)(?:\s|$)/u.test(value);

export const scanLiteralExpressionEnd = (source: string, start: number): number | undefined => {
  let quoted = false;
  for (let index = start; index < source.length; index += 1) {
    // An Actions escaped apostrophe is doubled, so it toggles twice with no text between.
    if (source[index] === "'") quoted = !quoted;
    else if (!quoted && source.startsWith("}}", index)) return index + 2;
  }
  return undefined;
};

/** Find a tag's closing delimiter without treating quotes or nested literals as delimiters. */
export const scanInterpolationEnd = (
  source: string,
  start: number,
): { readonly end: number; readonly trimRight: boolean } | undefined => {
  let quote: string | undefined;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== undefined) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (paren === 0 && bracket === 0 && brace === 0) {
      if (source.startsWith("-}}", index)) return { end: index, trimRight: true };
      if (source.startsWith("}}", index)) return { end: index, trimRight: false };
    }
    if (char === "(") paren += 1;
    if (char === ")" && paren > 0) paren -= 1;
    if (char === "[") bracket += 1;
    if (char === "]" && bracket > 0) bracket -= 1;
    if (char === "{") brace += 1;
    if (char === "}" && brace > 0) brace -= 1;
  }
  return undefined;
};
