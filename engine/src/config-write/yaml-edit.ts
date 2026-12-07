import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import { yamlScalarText } from "@lando/sdk/yaml";
import { Result } from "effect";
import { getAtPath } from "./dot-path";
import {
  type UnsupportedEdit,
  locateYamlEdit,
  scanYamlLines,
  subtreeHasAnchor,
  unsupported,
} from "./yaml-locate";

export type YamlEdit = {
  readonly source: string;
  readonly path: ValidationIssuePath;
  readonly next: unknown;
} & ({ readonly operation: "set" | "unset" } | { readonly operation: "append"; readonly value: string });

const fragment = (key: string, value: unknown, indent: number, ending: string) => {
  const emitted = emitLandofileYamlEither({ [key]: value });
  if (Result.isFailure(emitted)) return unsupported(emitted.failure.message);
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
  if (Result.isFailure(emitted)) return unsupported(emitted.failure.message);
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
  if (entry === undefined) {
    if (input.operation === "unset") return Result.succeed(input.source);
    const first = remaining[0];
    if (typeof first !== "string") return unsupported("Cannot create a list index.");
    const prefix = segments.slice(0, segments.length - remaining.length + 1);
    const emitted = fragment(first, getAtPath(input.next, prefix), indent, ending);
    if (Result.isFailure(emitted)) return Result.fail(emitted.failure);
    if (emptyFlowParent === "item" && parent !== undefined) {
      const [firstLine = "", ...rest] = emitted.success.slice(indent).split(ending);
      const comment = input.source.slice(parent.valueEnd, parent.line.contentEnd);
      return splice(parent.valueStart, parent.line.contentEnd, [firstLine + comment, ...rest].join(ending));
    }
    if (emptyFlowParent === "key" && parent !== undefined) {
      let start = parent.valueStart;
      while (start > 0 && input.source[start - 1] === " ") start -= 1;
      const comment = input.source.slice(parent.valueEnd, parent.line.contentEnd).trim();
      const newline = parent.line.end > parent.line.contentEnd ? ending : "";
      return splice(
        start,
        parent.line.end,
        `${comment === "" ? "" : ` ${comment}`}${ending}${emitted.success}${newline}`,
      );
    }
    const offset = entries.at(-1)?.regionEnd ?? parent?.line.end ?? input.source.length;
    return insertLine(offset, emitted.success);
  }
  if (input.operation === "append") {
    const item = yamlScalarText(input.value);
    if (entry.value.startsWith("[") && entry.value.endsWith("]")) {
      const inner = entry.value.slice(1, -1).trimEnd();
      const hasTrailingComma = inner.endsWith(",");
      const offset = entry.valueStart + 1 + inner.length - Number(hasTrailingComma);
      return splice(offset, offset, inner === "" ? item : `, ${item}`);
    }
    const firstItem = entry.children.find((line) => line.code.trim() !== "");
    if (entry.value !== "" || firstItem === undefined || !/^-\s/.test(firstItem.code))
      return unsupported("Expected a block list or a single-line flow list to append to.");
    return insertLine(entry.regionEnd, `${" ".repeat(firstItem.indent)}- ${item}`);
  }
  if (subtreeHasAnchor(entry))
    return unsupported("An anchor is defined inside the replaced or removed subtree.");
  const last = segments.at(-1);
  if (input.operation === "unset") {
    const marker = entry.line.marker;
    if (marker !== undefined) {
      const next = entries[1];
      // The marker moves onto the next field; comments and blank lines between them stay verbatim.
      if (next !== undefined)
        return splice(
          entry.line.start,
          next.line.start + next.line.indent,
          input.source.slice(entry.regionEnd, next.line.start) +
            input.source.slice(entry.line.start, marker.end),
        );
      const lastLine = [entry.line, ...entry.children].filter((line) => line.code.trim() !== "").at(-1);
      return splice(marker.end, lastLine?.contentEnd ?? entry.line.contentEnd, "{}");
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
    if (Result.isFailure(emitted)) return Result.fail(emitted.failure);
    const [first = "", ...rest] = emitted.success;
    const text = [first + suffix, ...rest].join(ending);
    return hasChildren
      ? splice(entry.valueStart, entry.regionEnd, text + tail)
      : splice(entry.valueStart, entry.line.contentEnd, text);
  }
  const emitted = fragment("value", value, 0, ending);
  if (Result.isFailure(emitted)) return Result.fail(emitted.failure);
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
