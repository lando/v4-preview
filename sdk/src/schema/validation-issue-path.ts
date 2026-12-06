import type { ValidationIssue, ValidationIssuePath } from "./validation-issue-schema.ts";

const IDENTIFIER = "[A-Za-z_][A-Za-z0-9_-]*";
const PLAIN_KEY = new RegExp(`^${IDENTIFIER}$`, "u");

/** Parse a config selector, including the canonical spelling of a diagnostic path. */
export const parseValidationIssuePath = (
  text: string,
  onBareKey?: (position: number, key: string) => void,
): ValidationIssuePath | undefined => {
  const bracket = /\[(?:(\d+)|("(?:[^"\\]|\\[\s\S])*"))\]/uy;
  const bare = /[^.\x5b]+/uy;
  const path: Array<string | number> = [];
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
      const [, index, quoted] = match;
      if (quoted !== undefined) {
        if (afterDot) return undefined;
        try {
          const key: unknown = JSON.parse(quoted);
          if (typeof key !== "string") return undefined;
          path.push(key);
        } catch (error) {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        }
      } else {
        const number = Number(index);
        if (!Number.isSafeInteger(number)) return undefined;
        path.push(number);
      }
      cursor = bracket.lastIndex;
    } else {
      if (cursor > 0 && !afterDot) return undefined;
      bare.lastIndex = cursor;
      const match = bare.exec(text);
      if (match === null) return undefined;
      onBareKey?.(path.length, match[0]);
      path.push(match[0]);
      cursor = bare.lastIndex;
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
