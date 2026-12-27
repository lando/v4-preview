import type { ValidationIssuePath } from "@lando/sdk/schema";
import {
  type YamlDocument,
  type YamlEntry,
  type YamlItem,
  type YamlNode,
  type YamlReadPolicy,
  yamlChild,
  yamlLine,
} from "@lando/sdk/yaml";
import { Result } from "effect";
import { getAtPath } from "./dot-path";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit";
import { editFlowItem } from "./yaml-flow-edit";
import { fragment, itemFragment } from "./yaml-fragment";
import {
  type FlowTarget,
  type LocatedEntry,
  explicitRefusal,
  flowTarget,
  listAppendSite,
  locateYamlEdit,
  nextLineComment,
  readEditDocument,
} from "./yaml-locate";

export interface YamlEdit {
  readonly path: ValidationIssuePath;
  readonly next: unknown;
  /** Only when the caller projected the logical edit with its anchor bindings intact. */
  readonly definition?: boolean;
  /** `append` writes the last entry of the list at `path` in `next` after the list's existing entries. */
  readonly operation: "set" | "unset" | "append";
}

export const spliceYamlEdit = (
  doc: YamlDocument,
  input: YamlEdit,
  policy: YamlReadPolicy,
): Result.Result<string, UnsupportedEdit> => {
  const segments = input.path;
  const unrepresentable = (message: string) => unsupported("unrepresentable-value", message, segments);
  const located = locateYamlEdit(doc, segments, input.operation, input.definition);
  if (Result.isFailure(located)) return Result.fail(located.failure);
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
    const start = node.anchor?.valueStart ?? node.start;
    if (start >= holder.line.end && start > holder.keyEnd) {
      const line = yamlLine(doc, start);
      const comment = nextLineComment(doc, holder);
      const [header = "", ...rest] = children.split(ending);
      return splice(line.start, line.contentEnd, [header + comment, ...rest].join(ending));
    }
    const suffix = source.slice(holder.valueEnd, holder.line.contentEnd);
    const newline = holder.line.end > holder.line.contentEnd ? ending : "";
    return splice(
      node.anchor?.end ?? holder.keyEnd,
      holder.line.end,
      `${suffix}${ending}${children}${newline}`,
    );
  };
  const childrenUnder = (holder: LocatedEntry, children: string, indent: number) => {
    if (!("marker" in holder.member) || holder.member.value.anchor) return blockUnder(holder, children);
    const [first = "", ...rest] = children.slice(indent).split(ending);
    const comment = source.slice(holder.valueEnd, holder.line.contentEnd);
    return splice(holder.valueStart, holder.line.contentEnd, [first + comment, ...rest].join(ending));
  };
  const definesAnchor = (node: YamlNode) =>
    [...doc.anchors.values()].some(
      (anchored) =>
        anchored.start >= node.start &&
        anchored.start < node.end &&
        !(input.definition && input.operation === "set" && anchored === node),
    );
  const anchorRefusal = () =>
    unsupported(
      "anchor-in-subtree",
      "An anchor is defined inside the replaced or removed subtree.",
      segments,
    );
  const editFlow = ({ flow, path, holder, indent, item }: FlowTarget, value: unknown) => {
    if (item && (input.operation === "unset" || value === null || typeof value !== "object")) {
      const node = item.list.items[item.index]?.value;
      if (node && definesAnchor(node)) return anchorRefusal();
      const change = editFlowItem(doc, item.list, item.index, input.operation, value);
      if (Result.isFailure(change)) return unrepresentable(change.failure);
      return splice(change.success.start, change.success.end, change.success.text);
    }
    if (flow.kind === "sequence" && "marker" in holder.member)
      return unsupported("flow-collection", "A list directly inside a list has no block form.", path);
    const expand = (members: readonly (YamlEntry | YamlItem)[]) => {
      const children = members.map((member) => {
        const lead = "keySpan" in member ? `${source.slice(member.keySpan.start, member.keySpan.end)}:` : "-";
        return `${" ".repeat(indent)}${lead} ${source.slice(member.value.start, member.value.end)}`;
      });
      return childrenUnder(holder, children.join(ending), indent);
    };
    const edited = expand(flow.kind === "mapping" ? flow.entries : flow.items).pipe(
      Result.flatMap((text) => readEditDocument(text, policy)),
      Result.flatMap((expanded) => spliceYamlEdit(expanded, input, policy)),
    );
    if (
      Result.isFailure(edited) ||
      input.operation !== "unset" ||
      flow.kind === "sequence" ||
      segments.length > path.length + 1
    )
      return edited;
    // The expansion puts the mapping's comment on its first entry, so expand without the removed one.
    const removed = yamlChild(flow, segments.at(-1) ?? "");
    const kept = flow.entries.filter((entry) => entry !== removed);
    return kept.length > 0 ? expand(kept) : splice(flow.anchor?.valueStart ?? flow.start, flow.end, "{}");
  };
  if ("flow" in located.success) return editFlow(located.success, getAtPath(input.next, segments));
  const { entry } = located.success;
  if (entry === undefined) {
    if (input.operation === "unset") return Result.succeed(source);
    const { key, prefix, indent, insert } = located.success;
    const emitted = fragment(key, getAtPath(input.next, prefix), indent, ending);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    if (doc.root.style === "flow" && doc.root.entries.length === 0) {
      const line = yamlLine(doc, doc.root.start);
      const comment = source.slice(doc.root.end, line.contentEnd);
      const [first, ...rest] = emitted.success.split(ending);
      return splice(doc.root.start, line.contentEnd, [first + comment, ...rest].join(ending));
    }
    return typeof insert === "number"
      ? insertLine(insert, emitted.success)
      : childrenUnder(insert, emitted.success, indent);
  }
  const { soleChildOf: parent, path, followingField } = located.success;
  const { indent } = entry;
  if (input.operation === "append") {
    const list = getAtPath(input.next, segments);
    if (!Array.isArray(list) || list.length === 0)
      return unsupported("uncertain-syntax", "Expected a list to append to.", segments);
    const item: unknown = list.at(-1);
    const node = entry.member.value;
    if (node.kind === "sequence" && node.style === "flow") {
      const target = flowTarget(entry, node, segments);
      const index = node.items.length;
      if (index > 0) return editFlow({ ...target, item: { list: node, index } }, item);
      if ("marker" in entry.member) return editFlow(target, item);
      const emitted = itemFragment(item, target.indent + 2);
      if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
      return blockUnder(entry, `${" ".repeat(target.indent)}- ${emitted.success.join(ending)}`);
    }
    if (node.kind !== "sequence" || node.style !== "block")
      return unsupported(
        "uncertain-syntax",
        "Expected a block list or a single-line flow list to append to.",
        segments,
      );
    // After the last item and the comments it owns, before comments at the items' column.
    const site = listAppendSite(doc, node);
    if (!site) return unsupported("uncertain-syntax", "Expected a list item.", segments);
    const { marker, offset } = site;
    const emitted = itemFragment(item, marker.length);
    if (Result.isFailure(emitted)) return unrepresentable(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    return insertLine(offset, [marker + first, ...rest].join(ending));
  }
  const node = entry.member.value;
  if (definesAnchor(node)) return anchorRefusal();
  const last = path.at(-1);
  if (input.operation === "unset") {
    if (entry.marker !== undefined) {
      const markerEnd = entry.marker.end;
      const next = followingField;
      const markerText = source.slice(entry.line.start, markerEnd);
      // The marker moves onto the next field. Comments between them move above it at the marker's
      // column, where they cannot read as the previous item's block-scalar content.
      if (next !== undefined) {
        if (next.explicit) return explicitRefusal(segments);
        const nextStart = next.keySpan.start;
        return splice(
          entry.line.start,
          nextStart,
          source
            .slice(entry.deletionEnd, yamlLine(doc, nextStart).start)
            .replace(/^[ \t]*(?=#)/gm, source.slice(entry.line.start, entry.marker.start)) + markerText,
        );
      }
      const tail = source[entry.deletionEnd - 1] === "\n" ? ending : "";
      return splice(markerEnd, entry.deletionEnd, `{}${tail}`);
    }
    if (parent !== undefined) {
      const anchor = parent.member.value.anchor;
      const gap = anchor || source[parent.valueStart - 1] === ":" ? " " : "";
      const suffix = source.slice(parent.valueEnd, parent.line.end);
      return splice(
        anchor?.end ?? parent.valueStart,
        entry.deletionEnd,
        `${gap}${typeof last === "number" ? "[]" : "{}"}${suffix.startsWith("#") ? " " : ""}${suffix}`,
      );
    }
    return splice(entry.line.start, entry.deletionEnd, "");
  }
  const value = getAtPath(input.next, path);
  const { anchor } = node;
  const hasChildren = node.end > entry.line.contentEnd;
  const suffix = source.slice(entry.valueEnd, entry.line.contentEnd);
  // Creating children in place of null does not delete the parent's standalone notes.
  const replacementEnd = path.length < segments.length && !hasChildren ? entry.line.end : entry.deletionEnd;
  const tail = source[replacementEnd - 1] === "\n" ? ending : "";
  if (!anchor && typeof last === "number" && value !== null && typeof value === "object") {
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
  const lineBreak = rendered.indexOf(ending);
  const inline = lineBreak === -1 ? rendered.trimStart() : undefined;
  const gap = source[entry.valueStart - 1] === ":" ? " " : "";
  const commentGap = source[entry.valueEnd] === "#" ? " " : "";
  if (inline !== undefined) {
    if (anchor && node.kind === "scalar" && !("header" in node)) {
      const space = anchor.valueStart === anchor.end ? " " : "";
      return splice(anchor.valueStart, node.end, space + inline);
    }
    if (!anchor && !hasChildren) return splice(entry.valueStart, entry.valueEnd, gap + inline + commentGap);
  }
  let comment = suffix;
  if (anchor) {
    const { contentEnd } = yamlLine(doc, anchor.end);
    const headerValueEnd =
      anchor.valueStart <= contentEnd
        ? Math.min(contentEnd, Math.max(anchor.end, entry.valueEnd))
        : anchor.end;
    comment = source.slice(headerValueEnd, contentEnd);
  } else if (inline === undefined && suffix.startsWith("#")) {
    comment = source.slice(entry.keyEnd, entry.line.contentEnd);
  }
  const later = nextLineComment(doc, entry).trimStart();
  const retained = later ? ending + " ".repeat(indent + 2) + later : "";
  if (inline !== undefined) {
    const replacement = (anchor ? " " : gap) + inline + (anchor ? "" : commentGap);
    return splice(anchor?.end ?? entry.valueStart, replacementEnd, replacement + comment + retained + tail);
  }
  const children = rendered
    .slice(lineBreak + ending.length)
    .split(ending)
    .map((line) => " ".repeat(indent) + line)
    .join(ending);
  return splice(anchor?.end ?? entry.keyEnd, replacementEnd, comment + retained + ending + children + tail);
};
