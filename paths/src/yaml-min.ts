/** One cold-safe config.yml reader keeps runtime config and root selection in agreement. */

import {
  YamlScalarSyntaxError,
  decodeYamlQuotedScalar,
  plainYamlScalarProblem,
  resolveYamlPlainKey,
  resolveYamlPlainScalar,
} from "@lando/sdk/yaml";
import { MinimalYamlError, type YamlLocation, checkJsonKeys, recordKey } from "./yaml-keys.ts";

export { DuplicateYamlKeyError, MinimalYamlError } from "./yaml-keys.ts";

const locatedError = (
  category: string,
  at: YamlLocation,
  offset = 0,
  remediation?: string,
): MinimalYamlError =>
  new MinimalYamlError(
    `${category.replace(/\.$/, "")} at line ${at.line}, column ${at.column + offset}`,
    remediation,
  );

export const parseScalar = (value: string, location?: YamlLocation): unknown => {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed === "[]") return [];
  if (trimmed === "{}") return {};
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (trimmed.includes("{")) checkJsonKeys(trimmed, location ?? { line: 1, column: 1 });
      return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new MinimalYamlError(
        `Unsupported YAML value${location === undefined ? "" : ` at line ${location.line}, column ${location.column}`}`,
      );
    }
  }
  const at = location ?? { line: 1, column: 1 };
  const fail = (message: string, offset: number, remediation?: string): never => {
    throw locatedError(message, at, offset, remediation);
  };
  if (/^[|>]/.test(trimmed))
    fail("Block scalars are not supported in config.yml", 0, "Write the value as one quoted string.");
  const quoted = trimmed.startsWith('"') || trimmed.startsWith("'");
  try {
    if (quoted) return decodeYamlQuotedScalar(trimmed);
    const problem = plainYamlScalarProblem(trimmed, "block");
    if (problem !== undefined) fail(problem.message, problem.offset, problem.remediation);
    return resolveYamlPlainScalar(trimmed);
  } catch (error) {
    if (!(error instanceof YamlScalarSyntaxError)) throw error;
    return fail(error.message, error.offset, error.remediation);
  }
};

interface ParsedLine extends YamlLocation {
  readonly indent: number;
  readonly text: string;
}

const yamlError = (category: string, line: ParsedLine): MinimalYamlError =>
  new MinimalYamlError(`${category} at line ${line.line}, column ${line.indent + 1}`);

const MAPPING_KEY = String.raw`(?:[A-Za-z0-9_./-]+|"(?:[^"\\\u0000-\u001F]|\\.)*"|'(?:[^'\u0000-\u001F]|'')*')`;
const VALUE_PREFIX = new RegExp(`^ *(?:- \\s*)?(?:${MAPPING_KEY}:[ \\t]*)?`);
const MAP_ENTRY = new RegExp(`^(${MAPPING_KEY}):(.*)$`);
const LIST_MAP_ENTRY = new RegExp(`^(${MAPPING_KEY}):(?=\\s|$)(.*)$`);
const decodeKey = (key: string, at: YamlLocation): string => {
  try {
    return key.startsWith("'") || key.startsWith('"')
      ? decodeYamlQuotedScalar(key)
      : resolveYamlPlainKey(key);
  } catch (error) {
    if (!(error instanceof YamlScalarSyntaxError)) throw error;
    throw locatedError(error.message, at, error.offset, error.remediation);
  }
};

/** Track quotes in quoted scalars and JSON flow values, not apostrophes in plain text. */
const stripInlineComment = (line: string): string => {
  const valueStart = VALUE_PREFIX.exec(line)?.[0].length ?? 0;
  const value = line.slice(valueStart);
  const quoted = /^["'[{]/.test(value);
  if (!quoted) {
    for (let index = valueStart; index < line.length; index += 1) {
      if (line[index] === "#" && (index === valueStart || /\s/.test(line[index - 1] ?? ""))) {
        return line.slice(0, index);
      }
    }
    return line;
  }
  let inSingle = false;
  let inDouble = false;
  for (let index = valueStart; index < line.length; index += 1) {
    const char = line[index];
    if (inDouble && char === "\\") {
      index += 1;
      continue;
    }
    if (char === "'" && !inDouble) {
      if (inSingle && line[index + 1] === "'") {
        index += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (char === "#" && !inSingle && !inDouble && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
};

const toLines = (text: string): ReadonlyArray<ParsedLine> => {
  const lines: ParsedLine[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const withoutComment = stripInlineComment(rawLine);
    const trimmedLine = withoutComment.trim();
    if (trimmedLine === "" || trimmedLine.startsWith("#")) continue;
    const tab = withoutComment.match(/^ *\t/)?.[0].length;
    if (tab !== undefined)
      throw new MinimalYamlError(
        `Tabs are not allowed in YAML indentation at line ${index + 1}, column ${tab}`,
        "Indent with spaces.",
      );
    lines.push({
      indent: withoutComment.match(/^ */)?.[0].length ?? 0,
      column: withoutComment.length - withoutComment.trimStart().length + 1,
      line: index + 1,
      text: trimmedLine,
    });
  }
  return lines;
};

const scalarAfterKey = (at: YamlLocation, rawKey: string, rawValue: string) => {
  if (rawValue !== "" && !/^\s/.test(rawValue)) {
    throw locatedError(
      "Add a space after ':' in a YAML mapping",
      at,
      rawKey.length + 1,
      "Separate the mapping key from its value with a space.",
    );
  }
  if (rawValue.trim() === "") return {};
  return parseScalar(rawValue, {
    line: at.line,
    column: at.column + rawKey.length + 1 + rawValue.length - rawValue.trimStart().length,
  });
};

const parseList = (
  lines: ReadonlyArray<ParsedLine>,
  start: number,
  indent: number,
): readonly [ReadonlyArray<unknown>, number] => {
  const result: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) throw yamlError("Malformed YAML indentation", line);
    if (!line.text.startsWith("- ")) break;

    const rawItem = line.text.slice(2);
    const value = rawItem.trimStart();
    const at = { line: line.line, column: line.column + 2 + rawItem.length - value.length };
    if (value === "") throw yamlError("Malformed YAML", line);
    const [, firstKey, firstRawValue] = LIST_MAP_ENTRY.exec(value) ?? [];
    if (firstKey !== undefined && firstRawValue !== undefined) {
      const key = decodeKey(firstKey, at);
      const seen = new Map([[key, at]]);
      const item: Record<string, unknown> = {
        [key]: scalarAfterKey(at, firstKey, firstRawValue),
      };
      index += 1;
      while (index < lines.length) {
        const child = lines[index];
        if (child === undefined || child.indent <= indent) break;
        if (child.text.startsWith("- ")) break;
        // Accept both the first key's physical alignment and the legacy two-space indent.
        if (child.indent !== at.column - 1 && child.indent !== indent + 2) {
          throw yamlError("Malformed YAML indentation", child);
        }
        const [, childKey, childRawValue] = MAP_ENTRY.exec(child.text) ?? [];
        if (childKey === undefined || childRawValue === undefined) throw yamlError("Malformed YAML", child);
        const key = decodeKey(childKey, child);
        recordKey(seen, key, { line: child.line, column: child.column });
        Object.defineProperty(item, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: scalarAfterKey(child, childKey, childRawValue),
        });
        index += 1;
      }
      result.push(item);
      continue;
    }

    result.push(parseScalar(value, at));
    index += 1;
  }
  return [result, index];
};

const parseMap = (
  lines: ReadonlyArray<ParsedLine>,
  start: number,
  indent: number,
): readonly [Record<string, unknown>, number] => {
  const root: Record<string, unknown> = {};
  const seen = new Map<string, YamlLocation>();
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.text.startsWith("- ")) {
      if (line.indent > indent) throw yamlError("Malformed YAML indentation", line);
      break;
    }

    if (line.indent > indent) throw yamlError("Malformed YAML indentation", line);
    const [, rawKey, rawValue] = MAP_ENTRY.exec(line.text) ?? [];
    if (rawKey === undefined || rawValue === undefined) throw yamlError("Malformed YAML", line);
    const key = decodeKey(rawKey, line);
    recordKey(seen, key, { line: line.line, column: line.column });
    const assign = (value: unknown) =>
      Object.defineProperty(root, key, { configurable: true, enumerable: true, writable: true, value });
    if (rawValue.trim() === "") {
      const next = lines[index + 1];
      if (next === undefined || next.indent <= line.indent) {
        assign({});
        index += 1;
        continue;
      }
      if (next.text.startsWith("- ")) {
        const [items, nextIndex] = parseList(lines, index + 1, next.indent);
        assign(items);
        index = nextIndex;
        continue;
      }
      const [nested, nextIndex] = parseMap(lines, index + 1, next.indent);
      assign(nested);
      index = nextIndex;
      continue;
    }

    assign(scalarAfterKey(line, rawKey, rawValue));
    index += 1;
  }
  return [root, index];
};

export const parseMinimalYaml = (text: string): Record<string, unknown> => {
  // A byte order mark is not document content, so it must not shift first-line columns.
  const lines = toLines(text.replace(/^\uFEFF/, ""));
  const [parsed, index] = parseMap(lines, 0, 0);
  if (index < lines.length) {
    const line = lines[index];
    if (line !== undefined) throw yamlError("Malformed YAML", line);
  }
  return parsed;
};
