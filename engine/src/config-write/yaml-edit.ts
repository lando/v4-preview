import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";
import { getAtPath } from "./dot-path";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit";
import { scanYamlLines } from "./yaml-lines";
import { type LocatedEntry, listItemsUnder, locateYamlEdit, subtreeHasAnchor } from "./yaml-locate";

export interface YamlEdit {
  readonly source: string;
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

export const spliceYamlEdit = (input: YamlEdit): Result.Result<string, UnsupportedEdit> => {
  const scanned = scanYamlLines(input.source);
  if (Result.isFailure(scanned)) return Result.fail(scanned.failure);
  const segments = input.path;
  const unrepresentable = (message: string) => unsupported("unrepresentable-value", message, segments);
  const located = locateYamlEdit(scanned.success, segments);
  if (Result.isFailure(located)) return Result.fail(located.failure);
  const { entry, parent, remaining, entries, indent, emptyFlowParent } = located.success;
  const ending = input.source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const splice = (start: number, end: number, text: string) => {
    const next = input.source.slice(0, start) + text + input.source.slice(end);
    return Result.succeed(
      end === input.source.length && input.source !== "" && !/[\r\n]$/.test(input.source)
        ? next.replace(/(?:\r\n|\r|\n)$/, "")
        : next,
    );
  };
  const insertLine = (offset: number, text: string) => {
    const lead = offset > 0 && !/[\r\n]$/.test(input.source.slice(0, offset)) ? ending : "";
    const tail =
      offset < input.source.length || /[\r\n]$/.test(input.source) || input.source === "" ? ending : "";
    return splice(offset, offset, lead + text + tail);
  };
  // A key's single-line flow value becomes block children; the key line keeps its comment.
  const blockUnder = (holder: LocatedEntry, children: string) => {
    let start = holder.valueStart;
    while (start > 0 && input.source[start - 1] === " ") start -= 1;
    const comment = input.source.slice(holder.valueEnd, holder.line.contentEnd).trim();
    const newline = holder.line.end > holder.line.contentEnd ? ending : "";
    return splice(
      start,
      holder.line.end,
      `${comment === "" ? "" : ` ${comment}`}${ending}${children}${newline}`,
    );
  };
  if (entry === undefined) {
    if (input.operation === "unset") return Result.succeed(input.source);
    const first = remaining[0];
    const prefix = segments.slice(0, segments.length - remaining.length + 1);
    if (typeof first !== "string")
      return unsupported("sparse-index", "Sparse or missing list indices cannot be edited safely.", prefix);
    const emitted = fragment(first, getAtPath(input.next, prefix), indent, ending);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    if (emptyFlowParent === "item" && parent !== undefined) {
      const [firstLine = "", ...rest] = emitted.success.slice(indent).split(ending);
      const comment = input.source.slice(parent.valueEnd, parent.line.contentEnd);
      return splice(parent.valueStart, parent.line.contentEnd, [firstLine + comment, ...rest].join(ending));
    }
    if (emptyFlowParent === "key" && parent !== undefined) return blockUnder(parent, emitted.success);
    const offset = entries.at(-1)?.regionEnd ?? parent?.line.end ?? input.source.length;
    return insertLine(offset, emitted.success);
  }
  if (input.operation === "append") {
    const list = getAtPath(input.next, segments);
    if (!Array.isArray(list) || list.length === 0)
      return unsupported("uncertain-syntax", "Expected a list to append to.", segments);
    const item: unknown = list.at(-1);
    if (/^\[.*\]$/.test(entry.value)) {
      const emitted = fragment("value", item, 0, ending);
      if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
      const inline = emitted.success.slice("value:".length).trimStart();
      const inner = entry.value.slice(1, -1).trimEnd();
      if (inner.trim() !== "" && (item === null || typeof item !== "object") && !inline.includes(ending)) {
        const hasTrailingComma = inner.endsWith(",");
        const offset = entry.valueStart + 1 + inner.length - Number(hasTrailingComma);
        return splice(offset, offset, `, ${inline}`);
      }
      // A populated flow list stays one when a scalar joins it. An empty `[]` takes the canonical block
      // form, which every reader accepts (config.yml's reads only `[]`), and the Landofile parser rejects
      // populated flow mappings, so a structured entry turns the list into a block list too.
      if (typeof segments.at(-1) === "number")
        return unsupported("flow-collection", "Flow collections on the edited path.", segments);
      const block = fragment("value", list, entry.line.indent, ending);
      if (Result.isFailure(block)) return unrepresentable(block.failure);
      return blockUnder(entry, block.success.slice(block.success.indexOf(ending) + ending.length));
    }
    const firstItem = entry.children.find((line) => line.code.trim() !== "");
    const marker = firstItem?.code.match(/^-\s+/)?.[0];
    if (entry.value !== "" || firstItem === undefined || marker === undefined)
      return unsupported(
        "uncertain-syntax",
        "Expected a block list or a single-line flow list to append to.",
        segments,
      );
    // After the last item and the comments it owns, before comments at the items' column.
    const items = listItemsUnder(entry, segments);
    if (Result.isFailure(items)) return Result.fail(items.failure);
    const emitted = itemFragment(item, firstItem.indent + marker.length);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    return insertLine(
      items.success.at(-1)?.regionEnd ?? entry.regionEnd,
      [" ".repeat(firstItem.indent) + marker + first, ...rest].join(ending),
    );
  }
  if (subtreeHasAnchor(entry))
    return unsupported(
      "anchor-in-subtree",
      "An anchor is defined inside the replaced or removed subtree.",
      segments,
    );
  const last = segments.at(-1);
  if (input.operation === "unset") {
    const markerEnd = entry.line.markerEnd;
    if (markerEnd !== undefined) {
      const next = entries[1];
      const markerText = input.source.slice(entry.line.start, markerEnd);
      // The marker moves onto the next field. Comments between them move above it at the marker's
      // column, where they cannot read as the previous item's block-scalar content.
      if (next !== undefined)
        return splice(
          entry.line.start,
          next.line.start + next.line.indent,
          input.source
            .slice(entry.regionEnd, next.line.start)
            .replace(/^[ ]*(?=#)/gm, " ".repeat(markerText.length - markerText.trimStart().length)) +
            markerText,
        );
      const tail = /[\r\n]$/.test(input.source.slice(0, entry.regionEnd)) ? ending : "";
      return splice(markerEnd, entry.regionEnd, `{}${tail}`);
    }
    if (entries.length === 1 && parent !== undefined) {
      const gap = input.source[parent.valueStart - 1] === ":" ? " " : "";
      const suffix = input.source.slice(parent.valueEnd, parent.line.end);
      return splice(
        parent.valueStart,
        entry.regionEnd,
        `${gap}${typeof last === "number" ? "[]" : "{}"}${suffix.startsWith("#") ? " " : ""}${suffix}`,
      );
    }
    return splice(entry.line.start, entry.regionEnd, "");
  }
  const value = getAtPath(input.next, segments);
  const hasChildren = entry.children.some((line) => line.code.trim() !== "");
  const suffix = input.source.slice(entry.valueEnd, entry.line.contentEnd);
  const tail = /[\r\n]$/.test(input.source.slice(0, entry.regionEnd)) ? ending : "";
  if (typeof last === "number" && value !== null && typeof value === "object") {
    const emitted = itemFragment(value, entry.valueStart - entry.line.start);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    const text = [first + suffix, ...rest].join(ending);
    return hasChildren
      ? splice(entry.valueStart, entry.regionEnd, text + tail)
      : splice(entry.valueStart, entry.line.contentEnd, text);
  }
  const emitted = fragment("value", value, 0, ending);
  if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
  const rendered = emitted.success.slice("value:".length);
  const multiline = rendered.includes(ending);
  const inline = rendered.trimStart();
  const gap = input.source[entry.valueStart - 1] === ":" ? " " : "";
  const commentGap = input.source[entry.valueEnd] === "#" ? " " : "";
  if (!multiline && !hasChildren) return splice(entry.valueStart, entry.valueEnd, gap + inline + commentGap);
  const childText = multiline
    ? rendered
        .slice(rendered.indexOf(ending) + ending.length)
        .split(ending)
        .map((line) => " ".repeat(indent) + line)
        .join(ending)
    : "";
  if (!multiline) return splice(entry.valueStart, entry.regionEnd, gap + inline + commentGap + suffix + tail);
  const comment = suffix.trimStart();
  return splice(
    entry.keyEnd,
    entry.regionEnd,
    (comment === "" ? "" : ` ${comment}`) + ending + childText + tail,
  );
};
