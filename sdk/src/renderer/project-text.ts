import { escapeDiagnosticText } from "./validation-issue-text.ts";

// Characters that look like a space but are not one. `escapeDiagnosticText` writes out the invisible ones.
const OTHER_BLANK = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]/gu;
const PLAIN_WORD = /^[\w./\\:@%+=,~-]+$/u;

/** Write out every character that shows nothing or is not what it looks like, then count long runs of spaces. */
const visible = (text: string): string =>
  escapeDiagnosticText(text)
    .replace(OTHER_BLANK, (blank) => `\\u${blank.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/ {21,}/gu, (run) => `[${run.length} spaces]`);

/** One line of a project's text, exactly as it runs. Blanks at the end are written out. */
export const projectTextLine = (text: string): string =>
  visible(text).replace(/ +$/u, (blanks) => "\\u0020".repeat(blanks.length));

/**
 * Text from a project inside a sentence of Lando's: a plain word stays bare, and anything else is quoted.
 * Only quoted text has escapes, so a backslash in a bare word, such as in a Windows path, is just that.
 */
export const quoteProjectText = (text: string): string =>
  PLAIN_WORD.test(text) ? text : visible(JSON.stringify(text)).replaceAll("`", "\\u0060");

/**
 * A project's text as a block. Its lines are indented by four spaces and what Lando says about them by two,
 * so nothing the project writes can pass for Lando's words. One newline at the end is left out.
 */
export const projectTextLines = (text: string): readonly string[] => {
  const lines: string[] = [];
  let blank = 0;
  const flush = () => {
    lines.push(...(blank > 2 ? [`  (${blank} blank lines)`] : Array<string>(blank).fill("")));
    blank = 0;
  };
  for (const line of text.replace(/\n$/u, "").split("\n")) {
    if (/^[ \t]*$/u.test(line)) {
      blank += 1;
      continue;
    }
    flush();
    lines.push(`    ${projectTextLine(line)}`);
  }
  flush();
  return lines;
};
