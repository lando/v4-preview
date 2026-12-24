/**
 * A secret named inside a sentence (`Owner: web team. API_TOKEN: value`), as people write in comments.
 *
 * The scanner reads `key: value` only where the key starts its line, so this runs on its result. A sentence
 * does not say where the value ends, so the rest of the line is masked.
 */
import { REDACTED } from "./redactor.ts";
import { isStructuralRun } from "./secret-constructs.ts";
import { isBlank, isNameCode, nameRunEnd } from "./secret-lexeme.ts";
import { yamlPrefixStart } from "./secret-yaml-key.ts";

/** What can close a quoted, bracketed or Markdown-styled name before its colon. */
const NAME_CLOSERS = "\"'`*)]";

/** Mask the rest of one line after the first secret name and colon the scanner does not read as a key. */
export const redactProseField = (line: string): string => {
  let at = 0;
  while (at < line.length) {
    if (!isNameCode(line.charCodeAt(at))) {
      at += 1;
      continue;
    }
    const nameEnd = nameRunEnd(line, at);
    let colon = nameEnd;
    while (colon < line.length && NAME_CLOSERS.includes(line.charAt(colon))) colon += 1;
    while (isBlank(line.charCodeAt(colon))) colon += 1;
    const isScanned =
      colon === nameEnd && isBlank(line.charCodeAt(colon + 1)) && yamlPrefixStart(line, at) !== undefined;
    if (!isScanned && line.charAt(colon) === ":" && isStructuralRun(line.slice(at, nameEnd))) {
      let valueStart = colon + 1;
      while (isBlank(line.charCodeAt(valueStart))) valueStart += 1;
      return valueStart === line.length ? line : `${line.slice(0, valueStart)}${REDACTED}`;
    }
    at = nameEnd;
  }
  return line;
};
