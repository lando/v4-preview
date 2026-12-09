import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { type YamlDocument, yamlLine } from "@lando/sdk/yaml";
import { Result } from "effect";
import { getAtPath } from "./dot-path";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit";
import {
  type LocatedEntry,
  explicitRefusal,
  flowList,
  listItemsUnder,
  locateYamlEdit,
  nextLineComment,
} from "./yaml-locate";

export interface YamlEdit {
  readonly path: ValidationIssuePath;
  readonly next: unknown;
  /** `append` writes the last entry of the list at `path` in `next` after the list's existing entries. */
  readonly operation: "set" | "unset" | "append";
}

const fragment = (key: string, value: unknown, indent: number, ending: string) => {
  const emitted = emitLandofileYamlEither({ [key]: value });
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure.message);
  return Result.succeed(
    emitted.success
      .trimEnd()
      .split("\n")
      .map((line) => " ".repeat(indent) + line)
      .join(ending),
  );
};

/**
 * One list item as the Landofile emitter writes it: the first line without its `- ` marker, then
 * continuation lines indented to `contentIndent`, the column where the item's first key starts.
 */
const itemFragment = (value: unknown, contentIndent: number) => {
  const emitted = emitLandofileYamlEither({ value: [value] });
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure.message);
  const [first = "", ...rest] = emitted.success.trimEnd().split("\n").slice(1);
  return Result.succeed([
    first.slice("  - ".length),
    ...rest.map((line) => " ".repeat(contentIndent) + line.slice("    ".length)),
  ]);
};

export const spliceYamlEdit = (
  doc: YamlDocument,
  input: YamlEdit,
): Result.Result<string, UnsupportedEdit> => {
  const segments = input.path;
  const unrepresentable = (message: string) => unsupported("unrepresentable-value", message, segments);
  const located = locateYamlEdit(doc, segments);
  if (Result.isFailure(located)) return Result.fail(located.failure);
  const { entry, parent, remaining, entries, indent, emptyFlowParent } = located.success;
  const { text: source } = doc;
  const firstLine = yamlLine(doc, 0);
  const ending = source.slice(firstLine.contentEnd, firstLine.end) || "\n";
  const splice = (start: number, end: number, text: string) => {
    const next = source.slice(0, start) + text + source.slice(end);
    return Result.succeed(
      end === source.length && source !== "" && !source.endsWith("\n") ? next.replace(/\r?\n$/, "") : next,
    );
  };
  const insertLine = (offset: number, text: string) => {
    const lead = offset > 0 && source[offset - 1] !== "\n" ? ending : "";
    const tail = offset < source.length || source.endsWith("\n") || source === "" ? ending : "";
    return splice(offset, offset, lead + text + tail);
  };
  // A key's single-line flow value becomes block children; the key line keeps its comment.
  const blockUnder = (holder: LocatedEntry, children: string) => {
    const node = holder.member.value;
    if (node.start >= holder.line.end && node.start > holder.keyEnd) {
      const line = yamlLine(doc, node.start);
      const comment = nextLineComment(doc, holder);
      const [header = "", ...rest] = children.split(ending);
      return splice(line.start, line.contentEnd, [header + comment, ...rest].join(ending));
    }
    const suffix = source.slice(holder.valueEnd, holder.line.contentEnd);
    const newline = holder.line.end > holder.line.contentEnd ? ending : "";
    return splice(holder.keyEnd, holder.line.end, `${suffix}${ending}${children}${newline}`);
  };
  if (entry === undefined) {
    if (input.operation === "unset") return Result.succeed(source);
    const first = remaining[0];
    const prefix = segments.slice(0, segments.length - remaining.length + 1);
    if (typeof first !== "string")
      return unsupported("sparse-index", "Sparse or missing list indices cannot be edited safely.", prefix);
    const emitted = fragment(first, getAtPath(input.next, prefix), indent, ending);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    if (emptyFlowParent === "item" && parent !== undefined) {
      const [firstLine = "", ...rest] = emitted.success.slice(indent).split(ending);
      const comment = source.slice(parent.valueEnd, parent.line.contentEnd);
      return splice(parent.valueStart, parent.line.contentEnd, [firstLine + comment, ...rest].join(ending));
    }
    if (emptyFlowParent === "key" && parent !== undefined) return blockUnder(parent, emitted.success);
    const offset = entries.at(-1)?.regionEnd ?? parent?.line.end ?? source.length;
    return insertLine(offset, emitted.success);
  }
  if (input.operation === "append") {
    const list = getAtPath(input.next, segments);
    if (!Array.isArray(list) || list.length === 0)
      return unsupported("uncertain-syntax", "Expected a list to append to.", segments);
    const item: unknown = list.at(-1);
    const node = entry.member.value;
    if (flowList(node)) {
      const emitted = fragment("value", item, 0, ending);
      if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
      const inline =
        node.kind === "json" ? JSON.stringify(item) : emitted.success.slice("value:".length).trimStart();
      const inner = source.slice(node.start + 1, node.end - 1).trimEnd();
      if (inner.trim() !== "" && (item === null || typeof item !== "object") && !inline.includes(ending)) {
        const hasTrailingComma = inner.endsWith(",");
        const offset = node.start + 1 + inner.length - Number(hasTrailingComma);
        return splice(offset, offset, `, ${inline}`);
      }
      // Empty lists and structured additions use block form in both dialects.
      if (typeof segments.at(-1) === "number")
        return unsupported("flow-collection", "Flow collections on the edited path.", segments);
      const block = fragment("value", list, entry.indent, ending);
      if (Result.isFailure(block)) return unrepresentable(block.failure);
      return blockUnder(entry, block.success.slice(block.success.indexOf(ending) + ending.length));
    }
    if (node.kind !== "sequence" || node.style !== "block")
      return unsupported(
        "uncertain-syntax",
        "Expected a block list or a single-line flow list to append to.",
        segments,
      );
    // After the last item and the comments it owns, before comments at the items' column.
    const items = listItemsUnder(doc, node);
    const firstItem = items[0];
    if (!firstItem) return unsupported("uncertain-syntax", "Expected a list item.", segments);
    const marker = source.slice(firstItem.line.start, firstItem.keyEnd);
    const emitted = itemFragment(item, marker.length);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    return insertLine(items.at(-1)?.regionEnd ?? entry.regionEnd, [marker + first, ...rest].join(ending));
  }
  const node = entry.member.value;
  if ([...doc.anchors.values()].some((anchored) => anchored.start >= node.start && anchored.start < node.end))
    return unsupported(
      "anchor-in-subtree",
      "An anchor is defined inside the replaced or removed subtree.",
      segments,
    );
  const last = segments.at(-1);
  if (input.operation === "unset") {
    if (entry.marker !== undefined) {
      const markerEnd = entry.marker.end;
      const next = entries[1];
      const markerText = source.slice(entry.line.start, markerEnd);
      // The marker moves onto the next field. Comments between them move above it at the marker's
      // column, where they cannot read as the previous item's block-scalar content.
      if (next !== undefined) {
        if ("explicit" in next.member && next.member.explicit) return explicitRefusal(segments);
        return splice(
          entry.line.start,
          next.line.start + next.indent,
          source
            .slice(entry.deletionEnd, next.line.start)
            .replace(/^[ \t]*(?=#)/gm, source.slice(entry.line.start, entry.marker.start)) + markerText,
        );
      }
      const tail = source[entry.deletionEnd - 1] === "\n" ? ending : "";
      return splice(markerEnd, entry.deletionEnd, `{}${tail}`);
    }
    if (entries.length === 1 && parent !== undefined) {
      const gap = source[parent.valueStart - 1] === ":" ? " " : "";
      const suffix = source.slice(parent.valueEnd, parent.line.end);
      return splice(
        parent.valueStart,
        entry.deletionEnd,
        `${gap}${typeof last === "number" ? "[]" : "{}"}${suffix.startsWith("#") ? " " : ""}${suffix}`,
      );
    }
    return splice(entry.line.start, entry.deletionEnd, "");
  }
  const value = getAtPath(input.next, segments);
  const hasChildren = node.end > entry.line.contentEnd;
  const suffix = source.slice(entry.valueEnd, entry.line.contentEnd);
  const tail = source[entry.deletionEnd - 1] === "\n" ? ending : "";
  if (typeof last === "number" && value !== null && typeof value === "object") {
    const emitted = itemFragment(value, entry.valueStart - entry.line.start);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    const text = [first + suffix, ...rest].join(ending);
    return hasChildren
      ? splice(entry.valueStart, entry.deletionEnd, text + tail)
      : splice(entry.valueStart, entry.line.contentEnd, text);
  }
  const emitted = fragment("value", value, 0, ending);
  if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
  const rendered = emitted.success.slice("value:".length);
  const multiline = rendered.includes(ending);
  const inline = rendered.trimStart();
  const gap = source[entry.valueStart - 1] === ":" ? " " : "";
  const commentGap = source[entry.valueEnd] === "#" ? " " : "";
  if (!multiline && !hasChildren) return splice(entry.valueStart, entry.valueEnd, gap + inline + commentGap);
  const childText = multiline
    ? rendered
        .slice(rendered.indexOf(ending) + ending.length)
        .split(ending)
        .map((line) => " ".repeat(indent) + line)
        .join(ending)
    : "";
  const later = nextLineComment(doc, entry).trimStart();
  const retained = later ? ending + " ".repeat(entry.indent + 2) + later : "";
  if (!multiline)
    return splice(entry.valueStart, entry.deletionEnd, gap + inline + commentGap + suffix + retained + tail);
  const comment = suffix.startsWith("#") ? source.slice(entry.keyEnd, entry.line.contentEnd) : suffix;
  return splice(entry.keyEnd, entry.deletionEnd, comment + retained + ending + childText + tail);
};
