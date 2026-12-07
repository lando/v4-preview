import { stripYamlLineComment } from "../yaml/line-comment.ts";
import { YAML_IMPLICIT_KEY_LIMIT } from "../yaml/scalar.ts";
import { recognizeMappingEntry } from "./mapping-entry.ts";
import { type KeyPosition, parseError } from "./parse-diagnostic.ts";
import { YAML_REFERENCE_NAME_PATTERN } from "./yaml-references.ts";

export const ANCHOR_PREFIX_PATTERN = new RegExp(`^&${YAML_REFERENCE_NAME_PATTERN.source}\\s+`);

export interface ParsedLine {
  readonly indent: number;
  readonly line: number;
  readonly text: string;
  readonly sourceLines: ReadonlyArray<string>;
  readonly keyPosition?: KeyPosition;
  readonly valueColumn?: number;
}

const stripComment = (line: string): string => {
  const indent = line.match(/^ */)?.[0] ?? "";
  const itemStart = indent.length + (line.slice(indent.length).match(/^- +/)?.[0].length ?? 0);
  const entry = recognizeMappingEntry(line.slice(itemStart), { compactValue: itemStart === indent.length });
  const valueStart = entry === undefined ? itemStart : itemStart + entry.rawKey.length + 1;
  const whitespace = line.slice(valueStart).match(/^[ \t]*/)?.[0] ?? "";
  const rawValue = line.slice(valueStart + whitespace.length);
  const anchor = rawValue.match(ANCHOR_PREFIX_PATTERN)?.[0] ?? "";
  const tag = rawValue.slice(anchor.length).match(/^!(?:override|reset)\s+/)?.[0] ?? "";
  const offset = valueStart + whitespace.length + anchor.length + tag.length;
  return line.slice(0, offset) + stripYamlLineComment(line.slice(offset));
};

interface ExplicitKey {
  readonly text: string;
  readonly sequence: boolean;
  readonly indent: number;
  readonly position: KeyPosition;
}

export const toLines = (content: string, filePath: string): ReadonlyArray<ParsedLine> => {
  const lines: ParsedLine[] = [];
  const sourceLines = content.split(/\r?\n/);
  let explicitKey: ExplicitKey | undefined;
  for (const [index, rawLine] of sourceLines.entries()) {
    const line = index + 1;
    if (rawLine.includes("\t")) {
      throw parseError(filePath, `Tabs are not supported in Landofiles at line ${line}`, line);
    }

    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    const body = rawLine.slice(indent);
    // Normalize the emitter's explicit scalar-key pair while keeping both source positions.
    if (
      explicitKey !== undefined &&
      line === explicitKey.position.line + 1 &&
      indent === explicitKey.indent &&
      /^:(?: |$)/u.test(body)
    ) {
      const value = stripComment(`k${body}`).slice(1).trimEnd();
      lines.pop();
      lines.push({
        indent: explicitKey.sequence ? indent - 2 : indent,
        line,
        text: `${explicitKey.sequence ? "- " : ""}${explicitKey.text}${value}`,
        sourceLines,
        keyPosition: explicitKey.position,
        valueColumn: indent + 2,
      });
      explicitKey = undefined;
      continue;
    }

    const text = stripComment(rawLine).trim();
    if (text === "" || text.startsWith("#")) continue;
    explicitKey = undefined;
    const sequence = text.startsWith("- ? ");
    if (sequence || text.startsWith("? ")) {
      const key = stripYamlLineComment(text.slice(sequence ? 4 : 2)).trimEnd();
      const keyIndent = sequence ? indent + 2 : indent;
      if (key.length > YAML_IMPLICIT_KEY_LIMIT && recognizeMappingEntry(`${key}:`)?.rawKey === key) {
        explicitKey = { text: key, indent: keyIndent, sequence, position: { line, column: keyIndent + 3 } };
      }
    }
    lines.push({ indent, line, text, sourceLines });
  }
  return lines;
};
