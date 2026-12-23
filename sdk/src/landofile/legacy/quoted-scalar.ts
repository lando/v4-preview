import { YAML_ESCAPES } from "../../yaml/scalar-codec.ts";
import type { LegacyScalarNode } from "./contract.ts";
import type { LegacyScanner } from "./scanner.ts";

const trimTrailingSpace = (parts: string[]): void => {
  // Only the trailing fragments are inspected; discarded whitespace is never visited again.
  while (parts.length > 0) {
    const last = parts.at(-1) ?? "";
    let end = last.length;
    while (end > 0 && (last[end - 1] === " " || last[end - 1] === "\t")) end -= 1;
    if (end === 0) parts.pop();
    else {
      if (end !== last.length) parts[parts.length - 1] = last.slice(0, end);
      return;
    }
  }
};

const foldBreak = (scan: LegacyScanner, escaped: boolean): string => {
  let breaks = 0;
  do {
    scan.consumeBreak();
    scan.spaces();
    breaks += 1;
  } while (scan.atBreak);
  return escaped ? "\n".repeat(breaks - 1) : breaks === 1 ? " " : "\n".repeat(breaks - 1);
};

export const parseQuotedScalar = (scan: LegacyScanner): LegacyScalarNode => {
  const start = scan.offset;
  const quote = scan.char;
  scan.offset += 1;
  const parts: string[] = [];
  let segment = scan.offset;
  while (!scan.done) {
    const char = scan.char;
    if (char === quote) {
      parts.push(scan.content.slice(segment, scan.offset));
      scan.offset += 1;
      if (quote === "'" && scan.char === "'") {
        parts.push("'");
        scan.offset += 1;
        segment = scan.offset;
      } else return scan.scalar(parts.join(""), quote === "'" ? "single" : "double", start);
    } else if (char === "\\" && quote === '"') {
      const escapeStart = scan.offset;
      parts.push(scan.content.slice(segment, escapeStart));
      scan.offset += 1;
      if (scan.atBreak) {
        parts.push(foldBreak(scan, true));
        segment = scan.offset;
        continue;
      }
      const escapedChar = scan.char;
      scan.offset += 1;
      const width = escapedChar === "x" ? 2 : escapedChar === "u" ? 4 : escapedChar === "U" ? 8 : 0;
      if (width > 0) {
        const hex = scan.content.slice(scan.offset, scan.offset + width);
        if (hex.length !== width || !/^[\da-f]+$/i.test(hex))
          scan.fail("Invalid hexadecimal YAML escape.", escapeStart);
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
          scan.fail("Invalid Unicode YAML escape.", escapeStart);
        scan.offset += width;
        parts.push(String.fromCodePoint(code));
      } else {
        parts.push(
          YAML_ESCAPES[escapedChar] ??
            scan.fail(
              `Unknown YAML escape \\${escapedChar}.`,
              escapeStart,
              "Use a supported YAML escape or a single-quoted scalar.",
            ),
        );
      }
      segment = scan.offset;
    } else if (scan.atBreak) {
      parts.push(scan.content.slice(segment, scan.offset));
      trimTrailingSpace(parts);
      parts.push(foldBreak(scan, false));
      segment = scan.offset;
    } else {
      scan.offset += 1;
    }
  }
  return scan.fail(
    "Unterminated quoted YAML scalar.",
    start,
    "Close the scalar with its opening quote character.",
  );
};
