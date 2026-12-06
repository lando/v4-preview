/**
 * Landofile YAML parser with `!load` and `!import` extensions.
 *
 * `!load` returns the parsed/raw value directly. `!import` returns an
 * `ImportRef` that preserves the original filename in metadata; consumers
 * like the CA installer use this to choose a sensible in-container filename.
 *
 * Hint suffixes:
 * - `@string` — read as UTF-8 string
 * - `@yaml` — parse as YAML
 * - `@json` — parse as JSON
 * - `@binary` — read as bytes; emit base64
 *
 * Default inference (when no hint):
 * - `.yml` / `.yaml` → `@yaml`
 * - `.json` → `@json`
 * - otherwise → `@string`
 *
 * Dependency-free Landofile YAML subset (no external YAML parser).
 */
import { Effect } from "effect";

import type { LandofileParseError } from "../errors/index.ts";
import { LandofileParseError as LandofileParseErrorClass } from "../errors/index.ts";
import { stripYamlLineComment } from "../yaml/line-comment.ts";
import {
  YamlScalarSyntaxError,
  decodeYamlQuotedScalar,
  plainYamlScalarProblem,
  resolveYamlPlainScalar,
} from "../yaml/scalar-codec.ts";
import { flowMappingRemediation } from "./flow-mapping-remediation.ts";
import {
  type RawMappingEntry,
  assignKeyedValue,
  claimMappingKey,
  decodeMappingKey,
  recognizeMappingEntry,
} from "./mapping-entry.ts";
import { isLandofileOverride, isMergeDirective, override, reset } from "./merge-directives.ts";
import { type KeyPosition, type ParseCoordinates, parseError, yamlParseFailure } from "./parse-diagnostic.ts";
import {
  YAML_REFERENCE_NAME_PATTERN,
  type YamlReferenceState,
  bindYamlAnchor,
  makeYamlAlias,
  makeYamlReferenceState,
  parseYamlReferenceSyntax,
  reserveYamlAnchor,
  resolveYamlReferences,
} from "./yaml-references.ts";

export type LoadHint = "string" | "yaml" | "json" | "binary";

export interface ParseOptions {
  readonly file: string;
  readonly content: string;
  readonly cwd: string;
  /** Omit for source text. Extracted YAML must preserve lines and may adjust columns. */
  readonly coordinates?: ParseCoordinates;
  readonly limits?: {
    readonly maxContentBytes?: number;
    readonly maxDepth?: number;
  };
}

export type LandofileTag = "!reset" | "!override";

export interface LandofileTagOccurrence {
  readonly tag: LandofileTag;
  readonly line: number; // 1-based
  readonly column: number; // 1-based, column of the leading "!"
}

interface ParsedLine {
  readonly indent: number;
  readonly line: number;
  readonly text: string;
  readonly sourceLines: ReadonlyArray<string>;
}

const sequenceItem = (line: ParsedLine) => {
  const raw = line.text.slice(2);
  const value = raw.trimStart();
  return { value, column: line.indent + 3 + raw.length - value.length };
};

const DEFAULT_MAX_CONTENT_BYTES = 1024 * 1024;
const DEFAULT_MAX_DEPTH = 64;

const ANCHOR_PREFIX_PATTERN = new RegExp(`^&${YAML_REFERENCE_NAME_PATTERN.source}\\s+`);
const ALIAS_PREFIX_PATTERN = new RegExp(`^\\*${YAML_REFERENCE_NAME_PATTERN.source}`);

const assertContentSize = (content: string, filePath: string, maxContentBytes: number): void => {
  const actualContentBytes = Buffer.byteLength(content, "utf8");
  if (actualContentBytes > maxContentBytes) {
    throw parseError(
      filePath,
      `Landofile exceeds the maximum input size: ${actualContentBytes} bytes > ${maxContentBytes} bytes`,
      undefined,
      undefined,
      "Split the document or raise the configured maximum input size.",
    );
  }
};

const assertDepth = (filePath: string, line: number, depth: number, maxDepth: number): void => {
  if (depth > maxDepth) {
    throw parseError(
      filePath,
      `Landofile nesting depth exceeds the maximum depth of ${maxDepth} at line ${line}`,
      line,
      undefined,
      "Reduce block and flow nesting or raise the configured maximum depth.",
    );
  }
};

const stripComment = (line: string): string => {
  const indent = line.match(/^ */)?.[0] ?? "";
  const itemStart = indent.length + (line.slice(indent.length).match(/^- +/)?.[0].length ?? 0);
  const entry = recognizeMappingEntry(line.slice(itemStart), {
    compactValue: itemStart === indent.length,
  });
  const valueStart = entry === undefined ? itemStart : itemStart + entry.rawKey.length + 1;
  const whitespace = line.slice(valueStart).match(/^\s*/)?.[0] ?? "";
  const rawValue = line.slice(valueStart + whitespace.length);
  const anchor = rawValue.match(ANCHOR_PREFIX_PATTERN)?.[0] ?? "";
  const tag = rawValue.slice(anchor.length).match(/^!(?:override|reset)\s+/)?.[0] ?? "";
  const offset = valueStart + whitespace.length + anchor.length + tag.length;
  return line.slice(0, offset) + stripYamlLineComment(line.slice(offset));
};

interface FlowTokenContext {
  readonly closer: "]" | "}";
  state: "start" | "plain" | "complete";
}

// Only a token's opening character is structural. Quotes and unmatched closers
// inside plain scalars remain literal (for example `don't` and `a}`). Return
// malformed status as data so tag detection can still inspect later entries.
const splitInlineArray = (
  value: string,
): {
  readonly parts: ReadonlyArray<string>;
  readonly malformed: boolean;
  readonly mappingOffset: number | undefined;
} => {
  const parts: string[] = [];
  const contexts: FlowTokenContext[] = [{ closer: "]", state: "start" }];
  let start = 0;
  let malformed = false;
  let mappingOffset: number | undefined;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const context = contexts[contexts.length - 1];
    if (context === undefined || char === undefined) continue;
    if (quote !== undefined) {
      if (quote === '"' && char === "\\") index += 1;
      else if (quote === "'" && char === "'" && value[index + 1] === "'") index += 1;
      else if (char === quote) {
        quote = undefined;
        context.state = "complete";
      }
      continue;
    }
    if (/\s/.test(char)) continue;
    const next = value[index + 1];
    if (
      context.closer === "]" &&
      (char === ":" || (char === "?" && context.state === "start")) &&
      (next === undefined || /[\s,\]}]/.test(next))
    )
      mappingOffset ??= index;
    if (char === ":" && context.closer === "}") {
      context.state = "start";
      continue;
    }
    if (char === ",") {
      if (context.state === "start") malformed = true;
      context.state = "start";
      if (contexts.length === 1) {
        parts.push(value.slice(start, index));
        start = index + 1;
      }
      continue;
    }
    if (char === context.closer) {
      if (contexts.length === 1) {
        malformed = true;
        continue;
      }
      contexts.pop();
      const parent = contexts[contexts.length - 1];
      if (parent !== undefined) parent.state = "complete";
      continue;
    }
    if (context.state === "start") {
      const anchor = value.slice(index).match(ANCHOR_PREFIX_PATTERN)?.[0];
      if (anchor !== undefined) {
        index += anchor.length - 1;
        continue;
      }
      const alias = value.slice(index).match(ALIAS_PREFIX_PATTERN)?.[0];
      if (alias !== undefined) {
        index += alias.length - 1;
        context.state = "complete";
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
      if (char === "[" || char === "{") {
        contexts.push({ closer: char === "[" ? "]" : "}", state: "start" });
        continue;
      }
      if (char === "]" || char === "}") malformed = true;
      context.state = "plain";
    } else if (context.state === "complete") {
      malformed = true;
      context.state = "plain";
    }
  }
  if (quote !== undefined || contexts.length !== 1) malformed = true;
  const last = value.slice(start);
  // A trailing comma is valid YAML and does not manufacture an empty scalar.
  if (last.trim() !== "" || parts.length === 0) parts.push(last);
  return { parts, malformed, mappingOffset };
};

const parseInlineArray = (
  value: string,
  filePath: string,
  line: number,
  column: number,
  depth: number,
  maxDepth: number,
  references: YamlReferenceState,
): ReadonlyArray<unknown> => {
  assertDepth(filePath, line, depth, maxDepth);
  const inner = value.slice(1, -1);
  if (inner.trim() === "") return [];
  const { parts, malformed, mappingOffset } = splitInlineArray(inner);
  if (mappingOffset !== undefined)
    throw parseError(
      filePath,
      `Flow mappings are not supported in Landofiles at line ${line}. Use an indented block mapping instead.`,
      line,
      column + 1 + mappingOffset,
      flowMappingRemediation(value),
    );
  if (malformed) throw parseError(filePath, "Malformed YAML flow collection.", line, column);
  let cursor = 0;
  return parts.map((part) => {
    const offset = inner.indexOf(part, cursor);
    cursor = offset + part.length + 1;
    return parseScalar(
      part,
      filePath,
      line,
      column + 1 + offset,
      depth,
      maxDepth,
      references,
      undefined,
      "flow",
    );
  });
};

const locatedScalar = <T>(decode: () => T, filePath: string, position: ValuePosition): T => {
  try {
    return decode();
  } catch (error) {
    if (!(error instanceof YamlScalarSyntaxError)) throw error;
    throw parseError(
      filePath,
      error.message,
      position.line,
      position.column + error.offset,
      error.remediation,
    );
  }
};

const parseScalar = (
  value: string,
  filePath: string,
  line: number,
  column: number,
  depth: number,
  maxDepth: number,
  references: YamlReferenceState,
  parentKey?: string,
  scalarContext: "block" | "flow" = "block",
): unknown => {
  const trimmed = value.trim();

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const { parts, malformed } = splitInlineArray(trimmed);
    if (malformed || parts.length !== 1)
      throw parseError(
        filePath,
        "Malformed YAML quoted scalar.",
        line,
        column + Math.max(value.search(/\S/), 0),
      );
    return locatedScalar(() => decodeYamlQuotedScalar(trimmed), filePath, {
      line,
      column: column + Math.max(value.search(/\S/), 0),
    });
  }
  if (trimmed.startsWith("!")) {
    throw new LandofileParseErrorClass({
      filePath,
      line,
      column,
      message: "YAML tags are supported only as !override or !reset on mapping member values.",
      remediation:
        "Apply !reset to a mapping key, or !override the containing value with a complete valid replacement.",
    });
  }

  const reference = parseYamlReferenceSyntax(value, { line, column });
  if (reference.kind === "alias") return makeYamlAlias(reference);
  if (reference.kind === "anchor") {
    reserveYamlAnchor(references, reference);
    const anchored = parseScalar(
      reference.value,
      filePath,
      line,
      reference.valueColumn,
      depth,
      maxDepth,
      references,
      parentKey,
      scalarContext,
    );
    bindYamlAnchor(references, reference.name, anchored);
    return anchored;
  }

  if (trimmed === "") return "";
  if (
    (trimmed.startsWith("[") && !trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && !trimmed.endsWith("}"))
  )
    throw parseError(
      filePath,
      "Malformed YAML flow collection.",
      line,
      column + Math.max(value.search(/\S/), 0),
    );
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const leadingWhitespace = value.search(/\S/);
    return parseInlineArray(
      trimmed,
      filePath,
      line,
      column + Math.max(leadingWhitespace, 0),
      depth + 1,
      maxDepth,
      references,
    );
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    // The flow-empty map `{}` is the only inline object the Landofile emitter
    // produces (for empty records, which have no block sequence-item form).
    // Round-trip it while populated inline objects stay rejected.
    if (trimmed.slice(1, -1).trim() === "") return {};
    throw new LandofileParseErrorClass({
      message: `Inline objects are not supported in Landofiles at line ${line}. Use an indented block mapping instead.`,
      filePath,
      line,
      column: column + Math.max(value.search(/\S/), 0),
      remediation: flowMappingRemediation(trimmed, parentKey === undefined ? {} : { parentKey }),
    });
  }
  const position = { line, column: column + Math.max(value.search(/\S/), 0) };
  if (/^[|>](?:[+-]?[1-9]|[1-9][+-])$/.test(trimmed))
    throw parseError(
      filePath,
      "Block scalar indentation indicators are not supported in Landofiles.",
      line,
      position.column,
      "Remove the indentation digit from the block scalar header.",
    );
  const problem = plainYamlScalarProblem(trimmed, scalarContext);
  if (problem !== undefined)
    throw parseError(filePath, problem.message, line, position.column + problem.offset, problem.remediation);
  return locatedScalar(() => resolveYamlPlainScalar(trimmed), filePath, position);
};

const toLines = (content: string, filePath: string): ReadonlyArray<ParsedLine> => {
  const lines: ParsedLine[] = [];
  const sourceLines = content.split(/\r?\n/);
  for (const [index, rawLine] of sourceLines.entries()) {
    if (rawLine.includes("\t")) {
      throw parseError(filePath, `Tabs are not supported in Landofiles at line ${index + 1}`, index + 1);
    }

    const withoutComment = stripComment(rawLine);
    const text = withoutComment.trim();
    if (text === "" || text.startsWith("#")) continue;

    lines.push({ indent: withoutComment.match(/^ */)?.[0].length ?? 0, line: index + 1, text, sourceLines });
  }
  return lines;
};

interface ValuePosition {
  readonly line: number;
  readonly column: number;
}

const parseMemberPrefix = (value: string, location: ValuePosition) => {
  const reference = parseYamlReferenceSyntax(value, location);
  const anchor = reference.kind === "anchor" ? reference : undefined;
  let raw = anchor?.value ?? value.trim();
  const tag = raw.match(/^!(override|reset)(?=$|\s)/)?.[1];
  if (tag !== undefined) raw = raw.slice(tag.length + 1).trim();
  return { anchor, tag, raw };
};

// Skip indentation and an optional `&name` prefix so Compose tags after anchors
// are still matched at the tag token.
const skipValuePrefix = (value: string): { readonly text: string; readonly offset: number } => {
  const leadingWhitespace = value.search(/\S/);
  if (leadingWhitespace < 0) return { text: "", offset: 0 };
  const withoutIndent = value.slice(leadingWhitespace);
  const anchorLength = withoutIndent.match(ANCHOR_PREFIX_PATTERN)?.[0].length ?? 0;
  return { text: withoutIndent.slice(anchorLength), offset: leadingWhitespace + anchorLength };
};

const detectLeadingTag = (value: string, position: ValuePosition): LandofileTagOccurrence | undefined => {
  const { text: trimmed, offset } = skipValuePrefix(value);
  if (trimmed === "") return undefined;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return undefined;
  if (!/^!(?:reset|override)(?=$|\s)/.test(trimmed)) return undefined;

  return {
    tag: trimmed.startsWith("!reset") ? "!reset" : "!override",
    line: position.line,
    column: position.column + offset,
  };
};

const detectTagsInValue = (value: string, position: ValuePosition): ReadonlyArray<LandofileTagOccurrence> => {
  const leading = detectLeadingTag(value, position);
  if (leading !== undefined) return [leading];

  const { text: trimmed, offset } = skipValuePrefix(value);
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];

  const inner = trimmed.slice(1, -1);
  const occurrences: LandofileTagOccurrence[] = [];
  let cursor = 0;
  for (const item of splitInlineArray(inner).parts) {
    const itemOffset = inner.indexOf(item, cursor);
    const occurrence = detectLeadingTag(item, {
      line: position.line,
      column: position.column + offset + 1 + itemOffset,
    });
    if (occurrence !== undefined) occurrences.push(occurrence);
    cursor = itemOffset + item.length + 1;
  }
  return occurrences;
};

/** Throws LandofileParseError on tabs/oversize, exactly like parseYaml does. */
export const detectLandofileTags: (options: {
  readonly content: string;
  readonly file: string;
}) => ReadonlyArray<LandofileTagOccurrence> = ({ content, file }) => {
  assertContentSize(content, file, DEFAULT_MAX_CONTENT_BYTES);
  const occurrences: LandofileTagOccurrence[] = [];

  // YAML 1.2 reserves a leading unquoted `!` for tags. Match compose-go's
  // exact value/sequence-item tags without treating mapping keys as tags.
  const lines = toLines(content, file);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (line.text.startsWith("- ")) {
      const { value: sequenceValue, column: sequenceColumn } = sequenceItem(line);
      occurrences.push(...detectTagsInValue(sequenceValue, { line: line.line, column: sequenceColumn }));

      const sequenceEntry = recognizeMappingEntry(sequenceValue);
      if (sequenceEntry !== undefined) {
        occurrences.push(
          ...detectTagsInValue(sequenceEntry.rawValue, {
            line: line.line,
            column: sequenceColumn + sequenceEntry.rawKey.length + 1,
          }),
        );
        const indicator = parseMemberPrefix(sequenceEntry.rawValue, {
          line: line.line,
          column: sequenceColumn + sequenceEntry.rawKey.length + 1,
        }).raw;
        if (BLOCK_SCALAR_HEADER.test(indicator)) {
          const [, nextIndex] = parseBlockScalar(
            lines,
            file,
            index,
            { ...line, indent: sequenceColumn - 1 },
            indicator,
          );
          index = nextIndex - 1;
        }
      } else if (BLOCK_SCALAR_HEADER.test(sequenceValue.trim())) {
        const [, nextIndex] = parseBlockScalar(lines, file, index, line, sequenceValue.trim());
        index = nextIndex - 1;
      }
      continue;
    }

    const entry = recognizeMappingEntry(line.text, { compactValue: true });
    if (entry === undefined) {
      if (line.text.startsWith("["))
        occurrences.push(...detectTagsInValue(line.text, { line: line.line, column: line.indent + 1 }));
      continue;
    }
    occurrences.push(
      ...detectTagsInValue(entry.rawValue, {
        line: line.line,
        column: line.indent + entry.rawKey.length + 2,
      }),
    );
    const indicator = parseMemberPrefix(entry.rawValue, {
      line: line.line,
      column: line.indent + entry.rawKey.length + 2,
    }).raw;
    if (BLOCK_SCALAR_HEADER.test(indicator)) {
      const [, nextIndex] = parseBlockScalar(lines, file, index, line, indicator);
      index = nextIndex - 1;
    }
  }

  return occurrences;
};

const BLOCK_SCALAR_HEADER = /^([|>])([+-]?)$/;

const parseBlockScalar = (
  lines: ReadonlyArray<ParsedLine>,
  filePath: string,
  index: number,
  header: ParsedLine,
  indicator: string,
): readonly [string, number] => {
  const match = indicator.match(BLOCK_SCALAR_HEADER);
  if (match === null)
    throw parseError(filePath, `Malformed block scalar at line ${header.line}`, header.line);
  const style = match[1];
  const chomping = match[2];
  const source = header.sourceLines;
  const content: string[] = [];
  let contentIndent: number | undefined;
  let cursor = header.line;
  while (cursor < source.length) {
    const raw = source[cursor] ?? "";
    if (raw.trim() === "") {
      content.push("");
      cursor += 1;
      continue;
    }
    const lineIndent = raw.match(/^ */)?.[0].length ?? 0;
    if (lineIndent <= header.indent) break;
    contentIndent ??= lineIndent;
    if (lineIndent < contentIndent) {
      throw parseError(
        filePath,
        `Malformed YAML indentation at line ${cursor + 1}`,
        cursor + 1,
        lineIndent + 1,
      );
    }
    content.push(raw.slice(contentIndent));
    cursor += 1;
  }

  const finalBreak = content.length > 0 && (cursor < source.length || source.at(-1) === "");
  if (cursor === source.length && source.at(-1) === "" && content.at(-1) === "") content.pop();
  let trailingBlank = 0;
  while (content.at(-1) === "") {
    content.pop();
    trailingBlank += 1;
  }
  let body = "";
  if (style === "|") {
    body = content.join("\n");
  } else {
    let position = 0;
    while (position < content.length) {
      const current = content[position] ?? "";
      if (current === "") {
        body += "\n";
        position += 1;
        continue;
      }
      body += current;
      let blanks = 0;
      while (content[position + 1 + blanks] === "") blanks += 1;
      const next = content[position + 1 + blanks];
      if (next !== undefined) {
        const moreIndented = current.startsWith(" ") || next.startsWith(" ");
        body += blanks > 0 ? "\n".repeat(blanks + (moreIndented ? 1 : 0)) : moreIndented ? "\n" : " ";
      }
      position += blanks + 1;
    }
  }
  const suffix =
    chomping === "+"
      ? "\n".repeat(trailingBlank + (content.length > 0 && finalBreak ? 1 : 0))
      : content.length === 0 || !finalBreak || chomping === "-"
        ? ""
        : "\n";
  let nextIndex = index + 1;
  while (nextIndex < lines.length && (lines[nextIndex]?.line ?? Number.POSITIVE_INFINITY) <= cursor)
    nextIndex += 1;
  return [body + suffix, nextIndex];
};

const parseMap = (
  lines: ReadonlyArray<ParsedLine>,
  filePath: string,
  start: number,
  indent: number,
  depth: number,
  maxDepth: number,
  references: YamlReferenceState,
): readonly [Record<string, unknown>, number] => {
  const startLine = lines[start];
  if (startLine !== undefined) assertDepth(filePath, startLine.line, depth, maxDepth);

  const mapping: ParsedMapping = { values: {}, keyPositions: new Map() };
  let index = start;

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) {
      throw parseError(
        filePath,
        `Malformed YAML indentation at line ${line.line}`,
        line.line,
        line.indent + 1,
      );
    }
    if (line.text.startsWith("- ")) break;

    const entry = recognizeMappingEntry(line.text, { compactValue: true });
    if (entry === undefined) {
      throw parseError(filePath, `Malformed YAML at line ${line.line}`, line.line, 1);
    }

    index = parseMember(
      { lines, filePath, index, indent: line.indent, depth, maxDepth, references },
      entry,
      mapping,
    );
  }

  return [mapping.values, index];
};

const parseList = (
  lines: ReadonlyArray<ParsedLine>,
  filePath: string,
  start: number,
  indent: number,
  depth: number,
  maxDepth: number,
  references: YamlReferenceState,
): readonly [ReadonlyArray<unknown>, number] => {
  const startLine = lines[start];
  if (startLine !== undefined) assertDepth(filePath, startLine.line, depth, maxDepth);

  const result: unknown[] = [];
  let index = start;

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) {
      throw parseError(
        filePath,
        `Malformed YAML indentation at line ${line.line}`,
        line.line,
        line.indent + 1,
      );
    }
    if (!line.text.startsWith("- ")) break;

    const { value, column: valueColumn } = sequenceItem(line);
    if (/^-(?:\s|$)/.test(value))
      throw parseError(
        filePath,
        "Nested block sequences are not supported in Landofiles.",
        line.line,
        valueColumn,
        "Use a flow list for the nested sequence or quote the whole value to read it as a string.",
      );
    const reference = parseYamlReferenceSyntax(value, { line: line.line, column: valueColumn });
    const blockAnchor = reference.kind === "anchor" && reference.value === "" ? reference : undefined;
    if (blockAnchor !== undefined) {
      reserveYamlAnchor(references, blockAnchor);
      const next = lines[index + 1];
      if (next === undefined || next.indent <= line.indent) {
        const anchored = {};
        bindYamlAnchor(references, blockAnchor.name, anchored);
        result.push(anchored);
        index += 1;
        continue;
      }
      const [anchored, nextIndex] = parseChildNode(lines, filePath, index + 1, depth, maxDepth, references);
      bindYamlAnchor(references, blockAnchor.name, anchored);
      result.push(anchored);
      index = nextIndex;
      continue;
    }
    if (value === "") {
      throw parseError(
        filePath,
        `Only scalar arrays are supported in Landofiles at line ${line.line}`,
        line.line,
      );
    }

    if (BLOCK_SCALAR_HEADER.test(value)) {
      const [scalar, nextIndex] = parseBlockScalar(lines, filePath, index, line, value);
      result.push(scalar);
      index = nextIndex;
      continue;
    }

    const mapEntry = recognizeMappingEntry(value);
    if (mapEntry !== undefined) {
      const [item, nextIndex] = parseListItemMap(
        lines,
        filePath,
        index,
        line,
        valueColumn - 1,
        mapEntry,
        depth + 1,
        maxDepth,
        references,
      );
      result.push(item);
      index = nextIndex;
      continue;
    }

    result.push(parseScalar(value, filePath, line.line, valueColumn, depth, maxDepth, references));
    index += 1;
  }

  return [result, index];
};

const parseListItemMap = (
  lines: ReadonlyArray<ParsedLine>,
  filePath: string,
  startIndex: number,
  startLine: ParsedLine,
  childIndent: number,
  firstEntry: RawMappingEntry,
  depth: number,
  maxDepth: number,
  references: YamlReferenceState,
): readonly [Record<string, unknown>, number] => {
  assertDepth(filePath, startLine.line, depth, maxDepth);

  const mapping: ParsedMapping = { values: {}, keyPositions: new Map() };
  const member = { lines, filePath, indent: childIndent, depth, maxDepth, references };
  let index = parseMember({ ...member, index: startIndex }, firstEntry, mapping);

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < childIndent) break;
    if (line.text.startsWith("- ")) break;
    if (line.indent > childIndent) {
      throw parseError(
        filePath,
        `Malformed YAML indentation at line ${line.line}`,
        line.line,
        line.indent + 1,
      );
    }

    const entry = recognizeMappingEntry(line.text, { compactValue: true });
    if (entry === undefined) {
      throw parseError(filePath, `Malformed YAML at line ${line.line}`, line.line, 1);
    }
    index = parseMember({ ...member, index }, entry, mapping);
  }

  return [mapping.values, index];
};

const parseChildNode = (
  lines: ReadonlyArray<ParsedLine>,
  filePath: string,
  index: number,
  parentDepth: number,
  maxDepth: number,
  references: YamlReferenceState,
  parentKey?: string,
): readonly [unknown, number] => {
  const line = lines[index];
  if (line === undefined) throw parseError(filePath, "Missing child node.");
  if (line.text.startsWith("[") || line.text.startsWith("{")) {
    return [
      parseScalar(
        line.text,
        filePath,
        line.line,
        line.indent + 1,
        parentDepth,
        maxDepth,
        references,
        parentKey,
      ),
      index + 1,
    ];
  }
  return line.text.startsWith("- ")
    ? parseList(lines, filePath, index, line.indent, parentDepth + 1, maxDepth, references)
    : parseMap(lines, filePath, index, line.indent, parentDepth + 1, maxDepth, references);
};

interface MemberContext {
  readonly lines: ReadonlyArray<ParsedLine>;
  readonly filePath: string;
  readonly index: number;
  readonly indent: number;
  readonly depth: number;
  readonly maxDepth: number;
  readonly references: YamlReferenceState;
}

interface ParsedMapping {
  readonly values: Record<string, unknown>;
  readonly keyPositions: Map<string, KeyPosition>;
}

const parseMember = (context: MemberContext, recognized: RawMappingEntry, mapping: ParsedMapping): number => {
  const { lines, filePath, index, indent, depth, maxDepth, references } = context;
  const line = lines[index];
  if (line === undefined) throw parseError(filePath, "Missing mapping member.");
  const { rawKey, rawValue } = recognized;
  if (rawValue !== "" && !/^\s/.test(rawValue))
    throw parseError(
      filePath,
      "Add a space after ':' in a YAML mapping.",
      line.line,
      indent + rawKey.length + 2,
      "Separate the mapping key from its value with a space.",
    );
  const entry = {
    ...recognized,
    key: locatedScalar(() => decodeMappingKey(rawKey), filePath, { line: line.line, column: indent + 1 }),
  };
  claimMappingKey(mapping.keyPositions, entry, { line: line.line, column: indent + 1 });
  const location = { line: line.line, column: indent + entry.rawKey.length + 2 };
  const { anchor, tag, raw } = parseMemberPrefix(entry.rawValue, location);
  if (anchor !== undefined) reserveYamlAnchor(references, anchor);
  const fail = (message: string): never => {
    throw new LandofileParseErrorClass({
      filePath,
      ...location,
      message,
      remediation:
        "Use !override with an explicit value, or !reset with an ignored scalar or empty collection, on a mapping member.",
    });
  };
  if (tag !== undefined && raw.startsWith("!")) fail("A merge directive cannot carry a second YAML tag.");
  let value: unknown;
  let nextIndex = index + 1;
  if (BLOCK_SCALAR_HEADER.test(raw)) {
    [value, nextIndex] = parseBlockScalar(lines, filePath, index, { ...line, indent }, raw);
  } else if (raw === "") {
    const next = lines[index + 1];
    if (next !== undefined && next.indent > indent) {
      [value, nextIndex] = parseChildNode(lines, filePath, index + 1, depth, maxDepth, references, entry.key);
    } else {
      if (tag === "override") fail("!override requires an explicit value or an indented payload.");
      value = {};
    }
  } else if (tag === "reset") {
    if ((raw.startsWith("[") && !/^\[\s*\]$/.test(raw)) || (raw.startsWith("{") && !/^\{\s*\}$/.test(raw)))
      fail("!reset does not accept a populated collection payload.");
    value = undefined;
  } else {
    value = parseScalar(
      raw,
      filePath,
      line.line,
      location.column + Math.max(entry.rawValue.indexOf(raw), 0),
      depth,
      maxDepth,
      references,
      entry.key,
    );
  }
  if (
    tag === "reset" &&
    ((Array.isArray(value) && value.length > 0) ||
      (typeof value === "object" && value !== null && Object.keys(value).length > 0))
  )
    fail("!reset does not accept a populated collection payload.");
  if (tag === "override" && isMergeDirective(value)) fail("Merge directives cannot be nested directly.");
  const result = tag === "override" ? override(value) : tag === "reset" ? reset() : value;
  if (anchor !== undefined) bindYamlAnchor(references, anchor.name, result);
  assignKeyedValue(references, mapping.values, entry, result, location);
  return nextIndex;
};

const parseYaml = ({ content, file, limits }: ParseOptions): unknown => {
  const maxContentBytes = limits?.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  assertContentSize(content, file, maxContentBytes);

  const maxDepth = limits?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const lines = toLines(content, file);
  const references = makeYamlReferenceState(file);
  if (lines[0]?.text.startsWith("!"))
    throw new LandofileParseErrorClass({
      filePath: file,
      line: lines[0].line,
      column: 1,
      message: "Merge directives are not supported at document roots.",
      remediation: "Apply the directive to a mapping member, or override the containing collection.",
    });
  const [parsed, index] = parseMap(lines, file, 0, 0, 1, maxDepth, references);
  if (index < lines.length) {
    const line = lines[index];
    if (line !== undefined) {
      throw parseError(file, `Malformed YAML at line ${line.line}`, line.line, 1);
    }
  }
  const resolved = resolveYamlReferences(references, parsed, content.length, maxDepth);
  const check = (value: unknown, member: boolean): void => {
    if (isMergeDirective(value)) {
      if (!member)
        throw new LandofileParseErrorClass({
          filePath: file,
          line: undefined,
          column: undefined,
          message:
            "Merge directives require a mapping member, not a document root, sequence element, or another directive.",
          remediation: "Override the containing collection or apply !reset to a mapping key.",
        });
      if (isLandofileOverride(value)) check(value.value, false);
    } else if (Array.isArray(value)) {
      for (const entry of value) check(entry, false);
    } else if (typeof value === "object" && value !== null) {
      for (const entry of Object.values(value)) check(entry, true);
    }
  };
  check(resolved, false);
  return resolved;
};

export const parseLandofile = (options: ParseOptions): Effect.Effect<unknown, LandofileParseError> =>
  Effect.try({
    try: () => parseYaml(options),
    catch: (cause) => yamlParseFailure(cause, options.file, options.coordinates),
  });
