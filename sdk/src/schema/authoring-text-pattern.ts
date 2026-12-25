// ==== Lexical JSON Schema projections of authored Landofile text; the value parser stays authoritative.
// One scalar token as the value parser reads it. Text: a character other than `$` or `{`; a `$` that
// opens neither `${` nor a `$${` escape; the `$${` and `{{{{` escapes; an Actions `${{ }}` span through
// the first `}}` outside single quotes; a lone `{`; a `{{# #}}` comment. Expressions: `${secret:...}`
// and a `{{ }}` tag. Openers inside a span, comment, or tag start no token. The first characters pick
// at most one alternative and each body stops only at its terminator, so a match runs in linear time.
// An unescaped braced shell parameter matches no token.
const TEXT_TOKEN = String.raw`[^$\{]|\$(?!\{|\$\{)|\$\$\{|\$\{\{(?:[^'}]|'[^']*'|\}(?!\}))*\}\}|\{(?!\{)|\{\{\{\{|\{\{#(?:[^#]|#(?!\}\}))*#\}\}`;
// A tag ends at the first `}}` outside quotes and braces, as the tag scanner finds it: quoted strings
// are opaque, with backslash escapes, and braces nest. Braces nest three levels deep at most; a tag
// that nests deeper matches no token, so the pattern rejects it instead of reading its text wrongly.
const QUOTED = String.raw`'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"`;
const nested = (depth: number): string =>
  String.raw`\{(?:[^'"{}]|${QUOTED}${depth === 0 ? "" : `|${nested(depth - 1)}`})*\}`;
const TAG_BODY = String.raw`(?:[^'"{}]|${QUOTED}|${nested(2)}|\}(?!\}))+`;
const TAG = String.raw`\{\{(?!#|\{\{)${TAG_BODY}\}\}`;
const SECRET_REFERENCE = String.raw`\$\{secret:[^}]+\}`;
const SECRET_EXPRESSION_TOKEN = `${SECRET_REFERENCE}|${TAG}`;
/** One `{{ }}` tag and nothing around it, as a non-text site's expression arm publishes it. */
export const wholeTagPattern = new RegExp(`^${TAG}(?![\\s\\S])`);
/** Text with no braced shell parameter or secret reference, for ordinary string sites. */
export const shellFreeTextPattern = new RegExp(`^(?:${TEXT_TOKEN}|${TAG})*(?![\\s\\S])`);
/** Text holding at least one `{{ }}` interpolation and no braced shell parameter or secret reference. */
const COMPOSITE = `(?:${TEXT_TOKEN})*(?:${TAG})(?:${TEXT_TOKEN}|${TAG})*`;
export const compositeTemplatePattern = new RegExp(`^${COMPOSITE}(?![\\s\\S])`);
/** One whole `${secret:...}`, or text holding an interpolation and no reference, for grant sites. */
export const wholeSecretOrCompositePattern = new RegExp(`^(?:${SECRET_REFERENCE}|${COMPOSITE})(?![\\s\\S])`);
/** Text with no braced shell parameter, admitting `${secret:...}` at binding and lowered command sites. */
export const secretShellFreeTextPattern = new RegExp(
  `^(?:${TEXT_TOKEN}|${SECRET_EXPRESSION_TOKEN})*(?![\\s\\S])`,
);
/** Text holding at least one interpolation or secret reference, for secret-admitting sites. */
export const secretCompositeTemplatePattern = new RegExp(
  `^(?:${TEXT_TOKEN})*(?:${SECRET_EXPRESSION_TOKEN})(?:${TEXT_TOKEN}|${SECRET_EXPRESSION_TOKEN})*(?![\\s\\S])`,
);
