import { splitMappingEntry } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { stripYamlLineComment } from "@lando/sdk/yaml";
import { Result } from "effect";

/** Why the source editor refused an edit, as a stable code; the message says it for people. */
export type UnsupportedEditReason =
  | "tabs-or-document-marker"
  | "uncertain-indentation"
  | "uncertain-syntax"
  | "duplicate-key"
  | "tag-or-merge-key"
  | "anchor-or-alias"
  | "flow-collection"
  | "scalar-parent"
  | "block-scalar-parent"
  | "bare-item-marker"
  | "sparse-index"
  | "anchor-in-subtree"
  | "unrepresentable-value"
  | "round-trip-mismatch";

export interface UnsupportedEdit {
  readonly reason: UnsupportedEditReason;
  readonly message: string;
  /** The path prefix where the editor stopped; empty for the document root or the whole document. */
  readonly path: ValidationIssuePath;
}

export const unsupported = (
  reason: UnsupportedEditReason,
  message: string,
  path: ValidationIssuePath,
): Result.Result<never, UnsupportedEdit> => Result.fail({ reason, message, path });

export interface YamlLine {
  readonly start: number;
  readonly end: number;
  readonly contentEnd: number;
  readonly indent: number;
  readonly body: string;
  readonly code: string;
  /**
   * End of the `- ` marker, present only on a compact item's first line. `indent` then
   * measures the column of its first key, where the item's fields align.
   */
  readonly markerEnd?: number;
}

export const commentOffset = (text: string): number => stripYamlLineComment(text).length;

export const scanYamlLines = (source: string): Result.Result<readonly YamlLine[], UnsupportedEdit> => {
  const lines: YamlLine[] = [];
  let scalarIndent: number | undefined;
  for (const match of source.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    if (match[0] === "") continue;
    const start = match.index;
    const text = match[0].replace(/[\r\n]+$/, "");
    if (text.includes("\t") || /^(?:---|\.\.\.)(?:\s|$)/.test(text)) {
      return unsupported(
        "tabs-or-document-marker",
        "Tabs or document separators cannot be edited safely.",
        [],
      );
    }
    const body = text.trimStart();
    const indent = text.length - body.length;
    if (body !== "" && scalarIndent !== undefined && indent <= scalarIndent) scalarIndent = undefined;
    const scalarContent = scalarIndent !== undefined;
    if (!scalarContent) {
      const itemPrefix = body.match(/^-\s+/)?.[0] ?? "";
      const item = body.slice(itemPrefix.length);
      const mapping = splitMappingEntry(item, { compactValue: itemPrefix === "" });
      const raw = (mapping?.rawValue ?? (itemPrefix === "" ? "" : item)).trimStart();
      const value = raw.slice(0, commentOffset(raw)).trimEnd();
      if (/^(?:&[^\s,[\]{}]+\s+)?(?:!(?:override|reset)\s+)?[|>][+-]?$/.test(value)) {
        scalarIndent = indent + (mapping === undefined ? 0 : itemPrefix.length);
      }
    }
    lines.push({
      start,
      end: start + match[0].length,
      contentEnd: start + text.length,
      indent,
      body,
      code: !scalarContent && body.startsWith("#") ? "" : body,
    });
  }
  return Result.succeed(lines);
};

export interface LocatedEntry {
  readonly line: YamlLine;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly value: string;
  /**
   * End of the entry's last line of content, or of the last comment line indented deeper than the entry
   * that follows it: such comments belong to the entry's subtree. A comment at or left of the entry's
   * column, and anything after it, belongs to what follows.
   */
  readonly regionEnd: number;
  readonly children: readonly YamlLine[];
}

export interface LocatedEdit {
  readonly entry?: LocatedEntry | undefined;
  readonly parent?: LocatedEntry | undefined;
  readonly remaining: ValidationIssuePath;
  readonly entries: readonly LocatedEntry[];
  readonly indent: number;
  /**
   * The parent is an empty `{}` mapping (e.g. left by an unset); a set must rewrite it as a block
   * mapping, under its key or, for a list item, as a compact `- key: value` item.
   */
  readonly emptyFlowParent?: "key" | "item";
}

const itemScope = (item: LocatedEntry): readonly YamlLine[] => {
  const indent = item.valueStart - item.line.start;
  const body = item.line.body.slice(indent - item.line.indent);
  return [
    {
      ...item.line,
      indent,
      body,
      code: body,
      markerEnd: item.valueStart,
    },
    ...item.children,
  ];
};

/** Where the entry whose children these are ends: see `LocatedEntry.regionEnd`. */
const ownedEnd = (children: readonly YamlLine[], indent: number): number | undefined => {
  const lastContent = children.findLastIndex((child) => child.code.trim() !== "");
  let end = children[lastContent]?.end;
  for (const child of children.slice(lastContent + 1)) {
    if (child.body === "") continue;
    if (child.indent <= indent) break;
    end = child.end;
  }
  return end;
};

const entriesIn = (lines: readonly YamlLine[], segment: string | number, at: ValidationIssuePath) => {
  const indent = lines.find((line) => line.code.trim() !== "")?.indent ?? 0;
  const entries: LocatedEntry[] = [];
  const keys = new Set<string>();
  for (const [lineIndex, line] of lines.entries()) {
    if (line.code.trim() === "") continue;
    if (line.indent < indent)
      return unsupported("uncertain-indentation", "Uncertain indentation on the edited path.", at);
    if (line.indent !== indent) continue;
    const mapping = typeof segment === "string" ? splitMappingEntry(line.body) : undefined;
    const listItem = typeof segment === "number" && /^-\s+/.test(line.body);
    if (mapping === undefined && !listItem)
      return unsupported("uncertain-syntax", "Uncertain block syntax on the edited path.", at);
    const key = mapping?.key ?? String(entries.length);
    if (mapping?.isMergeKey)
      return unsupported("tag-or-merge-key", "An affected mapping uses merge keys.", at);
    if (keys.has(key)) return unsupported("duplicate-key", "Duplicate keys in an affected mapping.", at);
    keys.add(key);
    const prefixLength = mapping === undefined ? 1 : mapping.rawKey.length + 1;
    const keyEnd = line.start + line.indent + prefixLength;
    const afterKey = line.body.slice(prefixLength);
    const raw = afterKey.trimStart();
    // A compact `- key: value` item ends where its first field's value ends, so a `#` inside a
    // quoted field value is not mistaken for a comment.
    const itemMapping = listItem ? splitMappingEntry(raw) : undefined;
    const fieldValue = itemMapping?.rawValue.trimStart() ?? "";
    const value = (
      itemMapping === undefined
        ? stripYamlLineComment(raw)
        : raw.slice(0, raw.length - fieldValue.length + commentOffset(fieldValue))
    ).trimEnd();
    const valueStart = keyEnd + afterKey.length - raw.length;
    let boundary = lineIndex + 1;
    while (boundary < lines.length) {
      const child = lines[boundary];
      if (child !== undefined && child.code.trim() !== "" && child.indent <= indent) break;
      boundary += 1;
    }
    const children = lines.slice(lineIndex + 1, boundary);
    const last = ownedEnd(children, indent);
    entries.push({
      line,
      keyEnd,
      valueStart,
      valueEnd: valueStart + value.length,
      value,
      regionEnd: last ?? line.end,
      children,
    });
  }
  return Result.succeed({ entries, keys: [...keys], indent });
};

export const locateYamlEdit = (
  lines: readonly YamlLine[],
  segments: ValidationIssuePath,
): Result.Result<LocatedEdit, UnsupportedEdit> => {
  let scope = lines;
  let parent: LocatedEntry | undefined;
  for (const [i, segment] of segments.entries()) {
    const found = entriesIn(scope, segment, segments.slice(0, i));
    if (Result.isFailure(found)) return Result.fail(found.failure);
    const { entries, keys, indent } = found.success;
    const at = segments.slice(0, i + 1);
    const entry = typeof segment === "string" ? entries[keys.indexOf(segment)] : entries[segment];
    if (entry === undefined) {
      if (typeof segment === "number")
        return unsupported("sparse-index", "Sparse or missing list indices cannot be edited safely.", at);
      return Result.succeed({
        parent,
        remaining: segments.slice(i),
        entries,
        indent: entries.length > 0 ? indent : (parent?.line.indent ?? -2) + 2,
      });
    }
    if (/^!|^<<:/.test(entry.value))
      return unsupported("tag-or-merge-key", "Tags or merge keys on the edited path.", at);
    if (/^[&*]/.test(entry.value))
      return unsupported("anchor-or-alias", "Anchors or aliases on the edited path.", at);
    const final = i === segments.length - 1;
    const item = typeof segment === "number";
    if (!final && entry.value === "{}" && typeof segments[i + 1] === "string" && entry.children.length === 0)
      return Result.succeed({
        parent: entry,
        remaining: segments.slice(i + 1),
        entries: [],
        indent: item ? entry.valueStart - entry.line.start : entry.line.indent + 2,
        emptyFlowParent: item ? "item" : "key",
      });
    const wholeFlowValue = /^\[.*\]$|^\{.*\}$/.test(entry.value);
    if (/^[[{]/.test(entry.value) && !(final && wholeFlowValue))
      return unsupported("flow-collection", "Flow collections on the edited path.", at);
    if (final) return Result.succeed({ entry, parent, remaining: [], entries, indent });
    if (item && splitMappingEntry(entry.value) !== undefined) {
      parent = entry;
      scope = itemScope(entry);
      continue;
    }
    if (/^[|>]/.test(entry.value))
      return unsupported(
        "block-scalar-parent",
        "A block scalar on the edited path has no fields to edit.",
        at,
      );
    if (/^-(?:\s|$)/.test(entry.value))
      return unsupported(
        "uncertain-syntax",
        "A list nested on its parent item's line cannot be edited safely.",
        at,
      );
    if (entry.value !== "")
      return unsupported(
        "scalar-parent",
        "A scalar on the edited path has no fields or entries to edit.",
        at,
      );
    if (item)
      return unsupported(
        "bare-item-marker",
        "A list item whose mapping starts on the next line cannot be edited safely.",
        at,
      );
    parent = entry;
    scope = entry.children;
  }
  return unsupported("uncertain-syntax", "Empty edit path.", []);
};

/** The items of the block list under a located key, each with its owned region. */
export const listItemsUnder = (
  entry: LocatedEntry,
  at: ValidationIssuePath,
): Result.Result<readonly LocatedEntry[], UnsupportedEdit> =>
  Result.map(entriesIn(entry.children, 0, at), (found) => found.entries);

export const subtreeHasAnchor = (entry: LocatedEntry): boolean =>
  [entry.line, ...entry.children].some((line) =>
    /(?:^|:\s+|-\s+)&[\w-]+/.test(line.code.slice(0, commentOffset(line.code))),
  );
