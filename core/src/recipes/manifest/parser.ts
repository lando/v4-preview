import { RecipeManifestParseError } from "@lando/sdk/errors";
import { stripYamlLineComment } from "@lando/sdk/yaml";
import { Effect } from "effect";
import { type ScalarLocation, checkPlainKey, parseError, parseScalar } from "./scalar.ts";

export interface RecipeYamlParseOptions {
  readonly source: string;
  readonly content: string;
}

interface ParsedLine {
  readonly indent: number;
  readonly line: number;
  readonly text: string;
}

const stripComment = (line: string): string => {
  const prefix = line.match(/^ *(?:- +)?(?:[A-Za-z0-9_-]+:\s*)?/)?.[0] ?? "";
  return prefix + stripYamlLineComment(line.slice(prefix.length));
};

const guardKey = (source: string, key: string, line: number): void => {
  if (key === "__proto__") {
    throw parseError(source, `Reserved key \`__proto__\` is not allowed at line ${line}`, line);
  }
};

const recordKey = (seen: Map<string, ScalarLocation>, key: string, at: ScalarLocation): void => {
  checkPlainKey(key, at);
  guardKey(at.source, key, at.line);
  const first = seen.get(key);
  if (first !== undefined)
    throw parseError(
      at.source,
      `Duplicate key ${JSON.stringify(key)} at line ${at.line}, column ${at.column} (first declared at line ${first.line}, column ${first.column}).`,
      at.line,
      at.column,
      "Keep one entry for the key, combining its settings if needed.",
    );
  seen.set(key, at);
};

const checkMappingValue = (key: string, rawValue: string, at: ScalarLocation): void => {
  if (rawValue !== "" && !/^\s/.test(rawValue))
    throw parseError(
      at.source,
      "Add a space after ':' in a YAML mapping.",
      at.line,
      at.column + key.length + 1,
      "Separate the mapping key from its value with a space.",
    );
};

const toLines = (content: string, source: string): ReadonlyArray<ParsedLine> => {
  const lines: ParsedLine[] = [];
  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    if (rawLine.includes("\t")) {
      throw parseError(source, `Tabs are not supported in recipe.yml at line ${index + 1}`, index + 1);
    }

    const withoutComment = stripComment(rawLine);
    const text = withoutComment.trim();
    if (text === "" || text.startsWith("#")) continue;

    lines.push({ indent: withoutComment.match(/^ */)?.[0].length ?? 0, line: index + 1, text });
  }
  return lines;
};

const parseMap = (
  lines: ReadonlyArray<ParsedLine>,
  source: string,
  start: number,
  indent: number,
): readonly [Record<string, unknown>, number] => {
  const result: Record<string, unknown> = {};
  const seen = new Map<string, ScalarLocation>();
  let index = start;

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) {
      throw parseError(source, `Malformed YAML indentation at line ${line.line}`, line.line, line.indent + 1);
    }
    if (line.text.startsWith("- ")) break;

    const match = line.text.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (match === null) {
      throw parseError(source, `Malformed YAML at line ${line.line}`, line.line, 1);
    }

    const [, key, rawValue] = match as [string, string, string];
    const at = { source, line: line.line, column: line.indent + 1 };
    checkMappingValue(key, rawValue, at);
    recordKey(seen, key, at);

    if (rawValue.trim() === "") {
      const next = lines[index + 1];
      if (next === undefined || next.indent <= line.indent) {
        result[key] = {};
        index += 1;
        continue;
      }
      if (next.text.startsWith("- ")) {
        const [items, nextIndex] = parseList(lines, source, index + 1, next.indent);
        result[key] = items;
        index = nextIndex;
        continue;
      }
      const [nested, nextIndex] = parseMap(lines, source, index + 1, next.indent);
      result[key] = nested;
      index = nextIndex;
      continue;
    }

    result[key] = parseScalar(rawValue, { ...at, column: at.column + key.length + 1 }, { parentKey: key });
    index += 1;
  }

  return [result, index];
};

const parseList = (
  lines: ReadonlyArray<ParsedLine>,
  source: string,
  start: number,
  indent: number,
): readonly [ReadonlyArray<unknown>, number] => {
  const result: unknown[] = [];
  let index = start;

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) {
      throw parseError(source, `Malformed YAML indentation at line ${line.line}`, line.line, line.indent + 1);
    }
    if (!line.text.startsWith("- ")) break;

    const rawItem = line.text.slice(2);
    const value = rawItem.trimStart();
    const at = { source, line: line.line, column: indent + 3 + rawItem.length - value.length };
    if (value === "") {
      throw parseError(
        source,
        `Only scalar arrays or maps are supported in recipe.yml at line ${line.line}`,
        line.line,
      );
    }

    const mapMatch = value.match(/^([A-Za-z0-9_-]+):(?=\s|$)(.*)$/);
    if (mapMatch !== null) {
      const [, firstKey, firstRawValue] = mapMatch as [string, string, string];
      const [item, nextIndex] = parseListItemMap(lines, index, {
        at,
        childIndent: indent + 2,
        key: firstKey,
        rawValue: firstRawValue,
      });
      result.push(item);
      index = nextIndex;
      continue;
    }

    result.push(parseScalar(value, at));
    index += 1;
  }

  return [result, index];
};

const parseListItemMap = (
  lines: ReadonlyArray<ParsedLine>,
  startIndex: number,
  first: {
    readonly at: ScalarLocation;
    readonly childIndent: number;
    readonly key: string;
    readonly rawValue: string;
  },
): readonly [Record<string, unknown>, number] => {
  const {
    childIndent,
    at: { source },
  } = first;
  const item: Record<string, unknown> = {};
  const seen = new Map<string, ScalarLocation>();
  let index = startIndex + 1;

  const consumeKey = (key: string, rawValue: string, at: ScalarLocation): void => {
    checkMappingValue(key, rawValue, at);
    recordKey(seen, key, at);
    if (rawValue.trim() === "") {
      const next = lines[index];
      if (next === undefined || next.indent <= childIndent) {
        item[key] = {};
        return;
      }
      if (next.text.startsWith("- ")) {
        const [items, nextIndex] = parseList(lines, source, index, next.indent);
        item[key] = items;
        index = nextIndex;
        return;
      }
      const [nested, nextIndex] = parseMap(lines, source, index, next.indent);
      item[key] = nested;
      index = nextIndex;
      return;
    }
    item[key] = parseScalar(rawValue, { ...at, column: at.column + key.length + 1 }, { parentKey: key });
  };

  consumeKey(first.key, first.rawValue, first.at);

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined || line.indent < childIndent) break;
    if (line.text.startsWith("- ")) break;
    if (line.indent > childIndent) {
      throw parseError(source, `Malformed YAML indentation at line ${line.line}`, line.line, line.indent + 1);
    }

    const match = line.text.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (match === null) {
      throw parseError(source, `Malformed YAML at line ${line.line}`, line.line, 1);
    }
    const [, key, rawValue] = match as [string, string, string];
    index += 1;
    consumeKey(key, rawValue, { source, line: line.line, column: line.indent + 1 });
  }

  return [item, index];
};

const parseYaml = ({ source, content }: RecipeYamlParseOptions): unknown => {
  const lines = toLines(content, source);
  const [parsed, index] = parseMap(lines, source, 0, 0);
  if (index < lines.length) {
    const line = lines[index];
    if (line !== undefined) {
      throw parseError(source, `Malformed YAML at line ${line.line}`, line.line, 1);
    }
  }
  return parsed;
};

export const parseRecipeYaml = (
  options: RecipeYamlParseOptions,
): Effect.Effect<unknown, RecipeManifestParseError> =>
  Effect.try({
    try: () => parseYaml(options),
    catch: (cause) =>
      cause instanceof RecipeManifestParseError
        ? cause
        : new RecipeManifestParseError({
            message: cause instanceof Error ? cause.message : "Failed to parse recipe.yml.",
            source: options.source,
            line: undefined,
            column: undefined,
            remediation: `Inspect ${options.source} and correct the recipe manifest so it parses as valid YAML.`,
            cause,
          }),
  });
