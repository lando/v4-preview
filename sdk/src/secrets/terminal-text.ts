/**
 * Text as a terminal shows it, without the sequences that color it or move the cursor.
 *
 * A program that prints in color puts `ESC [ 32 m` between a name, its separator, and its value, which hides
 * the grammar. The scanner reads the text without them and maps each result back.
 */
import { SourceMap } from "./source-map.ts";

const ESC = "\\u001b";
const CSI = `(?:${ESC}\\[|\\u009b)`;
const OSC = `(?:${ESC}\\]|\\u009d)`;
const OSC_BODY = `[^\\u0007${ESC}\\u009c\\u009d\\r\\n]*`;
const OSC_END = `(?:\\u0007|\\u009c|${ESC}\\\\)`;
/** Every character that starts a sequence, for a regular expression's character class. */
export const INTRODUCERS = `${ESC}\\u009b\\u009d`;
const INTRODUCER = new RegExp(`[${INTRODUCERS}]`, "u");
/** Complete CSI and OSC sequences, and the character set that `tput sgr0` selects. */
const SEQUENCE = new RegExp(`${CSI}[0-?]*[ -/]*[@-~]|${OSC}${OSC_BODY}${OSC_END}|${ESC}[()][0-9A-Z]`, "gu");

const SEQUENCE_AT = new RegExp(SEQUENCE.source, "uy");

/** True when a complete sequence starts between `start` and `end`. */
export const holdsTerminalSequence = (text: string, start: number, end: number): boolean => {
  for (let index = start; index < end; index += 1) {
    SEQUENCE_AT.lastIndex = index;
    if (INTRODUCER.test(text.charAt(index)) && SEQUENCE_AT.test(text)) return true;
  }
  return false;
};

export interface TerminalText {
  readonly shown: string;
  /** Where the character at `index` of `shown` stands in the source, past any sequence before it. */
  readonly sourceOffset: (index: number) => number;
}

/** `undefined` for a text that holds no complete sequence. */
export const readTerminalText = (text: string): TerminalText | undefined => {
  if (!INTRODUCER.test(text)) return undefined;
  const map = new SourceMap(0);
  const parts: string[] = [];
  let length = 0;
  let cursor = 0;
  for (const match of text.matchAll(SEQUENCE)) {
    parts.push(text.slice(cursor, match.index));
    length += match.index - cursor;
    cursor = match.index + match[0].length;
    map.add(length, cursor);
  }
  if (cursor === 0) return undefined;
  parts.push(text.slice(cursor));
  return { shown: parts.join(""), sourceOffset: map.sourceOffset };
};
