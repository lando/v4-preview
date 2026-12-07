import { Schema } from "effect";
import type { ValidationIssue, ValidationIssuePath } from "./validation-issue-schema.ts";

const IDENTIFIER = "[A-Za-z_][A-Za-z0-9_-]*";
const PLAIN_KEY = new RegExp(`^${IDENTIFIER}$`, "u");
const QUOTED = String.raw`"(?:[^"\\]|\\[\s\S])*"`;
const BARE_VALUE = String.raw`[^\]"\s](?:[^\]"]*[^\]"\s])?`;

/**
 * One segment of a config selector as written. `bare` marks a dotted key (`list.0`), which a reader
 * may resolve as an index when it meets a list; `["0"]` is never bare. `Append` is `[+]`, which only a
 * write can resolve. `Match` is `[field=value]`: the one list entry whose own `field` is the string
 * `value`, which only the document being read or edited can resolve to an index.
 */
export const ConfigSelectorSegment = Schema.TaggedUnion({
  Key: { key: Schema.String, bare: Schema.Boolean },
  Index: { index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) },
  Append: {},
  Match: { field: Schema.String, value: Schema.String },
});
export type ConfigSelectorSegment = typeof ConfigSelectorSegment.Type;

const decodeQuoted = (quoted: string): string | undefined => {
  try {
    const decoded: unknown = JSON.parse(quoted);
    return typeof decoded === "string" ? decoded : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** Parse a config selector into its written segments, before any document resolves them. */
export const parseConfigSelector = (text: string): readonly ConfigSelectorSegment[] | undefined => {
  const bracket = new RegExp(
    String.raw`\[(?:(\d+)|(${QUOTED})|(\+)|(?:(${IDENTIFIER})|(${QUOTED}))=(?:(${QUOTED})|(${BARE_VALUE})))\]`,
    "uy",
  );
  const bare = /[^.\x5b]+/uy;
  const segments: ConfigSelectorSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const afterDot = text[cursor] === ".";
    if (afterDot) {
      if (cursor === 0 || cursor === text.length - 1) return undefined;
      cursor += 1;
    }
    if (text[cursor] === "[") {
      bracket.lastIndex = cursor;
      const match = bracket.exec(text);
      if (match === null) return undefined;
      const [, index, quoted, append, bareField, quotedField, quotedValue, bareValue] = match;
      if (index !== undefined) {
        const number = Number(index);
        if (!Number.isSafeInteger(number)) return undefined;
        segments.push({ _tag: "Index", index: number });
      } else if (afterDot) {
        return undefined;
      } else if (quoted !== undefined) {
        const key = decodeQuoted(quoted);
        if (key === undefined) return undefined;
        segments.push({ _tag: "Key", key, bare: false });
      } else if (append !== undefined) {
        segments.push({ _tag: "Append" });
      } else {
        const field = bareField ?? (quotedField === undefined ? undefined : decodeQuoted(quotedField));
        const value = bareValue ?? (quotedValue === undefined ? undefined : decodeQuoted(quotedValue));
        if (field === undefined || value === undefined) return undefined;
        segments.push({ _tag: "Match", field, value });
      }
      cursor = bracket.lastIndex;
    } else {
      if (cursor > 0 && !afterDot) return undefined;
      bare.lastIndex = cursor;
      const match = bare.exec(text);
      if (match === null) return undefined;
      segments.push({ _tag: "Key", key: match[0], bare: true });
      cursor = bare.lastIndex;
    }
  }
  return segments;
};

/**
 * Parse a config selector, including the canonical spelling of a diagnostic path. A selector with
 * `[+]` or `[field=value]` has no path until a document resolves it.
 */
export const parseValidationIssuePath = (text: string): ValidationIssuePath | undefined => {
  const segments = parseConfigSelector(text);
  if (segments === undefined) return undefined;
  const path: Array<string | number> = [];
  for (const segment of segments) {
    switch (segment._tag) {
      case "Key":
        path.push(segment.key);
        break;
      case "Index":
        path.push(segment.index);
        break;
      case "Append":
      case "Match":
        return undefined;
      default:
        return segment satisfies never;
    }
  }
  return path;
};

/** `services.web.environment["x.dotted"]` or `services.web.ports[0].mode`. Root is `""`. */
export const formatValidationIssuePath = (path: ValidationIssuePath): string => {
  let text = "";
  for (const segment of path) {
    if (typeof segment === "number") text += `[${segment}]`;
    else if (PLAIN_KEY.test(segment)) text += text === "" ? segment : `.${segment}`;
    else text += `[${JSON.stringify(segment)}]`;
  }
  return text;
};

/** One text line: `<path>: <message>`, root path with no prefix, suggestion on the same line. */
export const formatValidationIssueLine = (issue: ValidationIssue): string => {
  const where = formatValidationIssuePath(issue.path);
  const suggestion =
    issue.suggestion === undefined ? "" : `${/[.?!:]$/.test(issue.message) ? "" : "."} ${issue.suggestion}`;
  return where.length === 0 ? `${issue.message}${suggestion}` : `${where}: ${issue.message}${suggestion}`;
};
