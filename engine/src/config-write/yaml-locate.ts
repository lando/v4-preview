import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import {
  type YamlBlockItem,
  type YamlDocument,
  type YamlEntry,
  type YamlLine,
  type YamlNode,
  YamlReadError,
  type YamlReadPolicy,
  type YamlSequence,
  type YamlSpan,
  readYamlDocument,
  yamlChild,
  yamlLine,
} from "@lando/sdk/yaml";
import { Result } from "effect";
import { type UnsupportedEdit, unsupported } from "./unsupported-edit.ts";
import { aliasRefusal, mergeSource } from "./yaml-reference.ts";

export const readEditDocument = (source: string, policy: YamlReadPolicy) => {
  try {
    return Result.succeed(readYamlDocument(source, policy));
  } catch (error) {
    if (!(error instanceof YamlReadError)) throw error;
    return unsupported("uncertain-syntax", "The YAML source cannot be located safely.", []);
  }
};

type Member = YamlEntry | YamlBlockItem;
export interface FlowListTarget {
  readonly flow: Extract<YamlSequence, { style: "flow" }>;
  readonly holder: LocatedEntry;
  readonly index: number;
}
export interface LocatedEntry {
  readonly member: Member;
  readonly line: YamlLine;
  readonly indent: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly regionEnd: number;
  readonly deletionEnd: number;
  readonly marker?: YamlSpan;
}

// A multiline value's span includes later lines; a header splice must stop before its comment.
const headerEnd = (doc: YamlDocument, node: YamlNode): number => {
  if (node.anchor) {
    const first =
      node.kind === "mapping"
        ? node.entries[0]?.keySpan
        : node.kind === "sequence" && node.style === "block"
          ? node.items[0]?.marker
          : undefined;
    if (first && first.start >= yamlLine(doc, node.anchor.end).end) return node.anchor.end;
  }
  switch (node.kind) {
    case "mapping": {
      const first = node.entries[0];
      if (!first) return node.end;
      if (first.explicit) return first.keySpan.end;
      return first.value.start > yamlLine(doc, first.colon).contentEnd
        ? first.colon
        : headerEnd(doc, first.value);
    }
    case "sequence": {
      if (node.style === "flow") return node.end;
      const first = node.items[0];
      return first ? headerEnd(doc, first.value) : node.end;
    }
    case "scalar":
      return "header" in node ? node.header.end : node.end;
    case "tagged":
      return node.payload && node.payload.start <= yamlLine(doc, node.tagSpan.end).contentEnd
        ? headerEnd(doc, node.payload)
        : node.tagSpan.end;
    case "alias":
      return node.end;
    default:
      return node satisfies never;
  }
};

const geometry = (doc: YamlDocument, member: Member, marker?: YamlSpan): LocatedEntry => {
  const start = "keySpan" in member ? (member.explicit?.start ?? member.keySpan.start) : member.marker.start;
  const keyEnd = "colon" in member ? member.colon : member.marker.end;
  const line = yamlLine(doc, start);
  const indent = start - line.start;
  const node = member.value;
  const inline = node.start <= line.contentEnd && node.end > keyEnd;
  const valueStart = inline
    ? node.start
    : keyEnd + (/^[ \t]*/.exec(doc.text.slice(keyEnd, line.contentEnd))?.[0].length ?? 0);
  const valueEnd = inline ? headerEnd(doc, node) : valueStart;
  const last = yamlLine(doc, Math.max(keyEnd - 1, node.end - 1));
  let regionEnd = last.end;
  let deletionEnd = last.end;
  for (
    let row = last;
    row.start > line.start && !doc.text.slice(row.start, row.contentEnd).trim();
    row = yamlLine(doc, row.start - 1)
  )
    deletionEnd = row.start;
  // Only blank lines and deeper standalone comments after the node can belong to its region.
  for (let i = last.number; i < doc.lineStarts.length; i++) {
    const offset = doc.lineStarts[i];
    if (offset === undefined) break;
    const row = yamlLine(doc, offset);
    const text = doc.text.slice(offset, row.contentEnd);
    const body = text.trimStart();
    if (!body) continue;
    if (!body.startsWith("#") || text.length - body.length <= indent) break;
    regionEnd = deletionEnd = row.end;
  }
  return {
    member,
    line,
    indent,
    keyEnd,
    valueStart,
    valueEnd,
    regionEnd,
    deletionEnd,
    ...(marker && marker.start >= line.start ? { marker } : {}),
  };
};

type LocatedEdit = {
  readonly entries: readonly LocatedEntry[];
  readonly indent: number;
} & (
  | { readonly entry: LocatedEntry; readonly parent: LocatedEntry | undefined }
  | ({
      readonly entry: undefined;
      readonly key: string;
      readonly prefix: ValidationIssuePath;
    } & (
      | { readonly emptyFlowParent: false; readonly parent: LocatedEntry | undefined }
      | { readonly emptyFlowParent: "key" | "item"; readonly parent: LocatedEntry }
    ))
);

export const locateYamlEdit = (
  doc: YamlDocument,
  segments: ValidationIssuePath,
  operation: "set" | "unset" | "append",
  definition = false,
): Result.Result<LocatedEdit | FlowListTarget, UnsupportedEdit> => {
  let scope: YamlNode = doc.root;
  let parent: LocatedEntry | undefined;
  for (const [i, segment] of segments.entries()) {
    const at = segments.slice(0, i);
    const child = yamlChild(scope, segment);
    if (child && "explicit" in child && child.explicit) return explicitRefusal([...at, segment]);
    let members: readonly Member[];
    switch (scope.kind) {
      case "mapping": {
        const last = i + 1 === segments.length;
        if ((operation === "unset" && last) || (!child && (!last || operation !== "set"))) {
          const path = [...at, segment];
          const source = mergeSource(doc, scope, path);
          if (source)
            return Result.fail({
              reason: "merged-key",
              path,
              message: `The mapping's merge keys supply this value from \`${source}\`. ${last && operation === "unset" ? "Removing it would leave the merged value in effect." : "Editing below it would replace the entire inherited value."}`,
              suggestion: (command) =>
                `Set \`${formatValidationIssuePath(path)}\` as a whole instead, or edit the merge source with \`${command} edit\`.`,
            });
        }
        members = scope.entries;
        break;
      }
      case "sequence":
        if (scope.style === "block" && typeof segment === "number") {
          members = scope.items;
          break;
        }
        return unsupported(
          scope.style === "flow" ? "flow-collection" : "uncertain-syntax",
          "Cannot edit this list through the given path.",
          at,
        );
      case "scalar":
        return "header" in scope
          ? unsupported("block-scalar-parent", "A block scalar on the edited path has no fields to edit.", at)
          : unsupported("scalar-parent", "A scalar on the edited path has no fields or entries to edit.", at);
      default:
        return scope satisfies never;
    }
    const holder = parent?.member;
    const entries = members.map((member, index) =>
      geometry(doc, member, index === 0 && holder && "marker" in holder ? holder.marker : undefined),
    );
    const entry = entries.find((e) => e.member === child);
    const indent = entry?.indent ?? entries[0]?.indent ?? (parent?.indent ?? -2) + 2;
    if (!entry) {
      if (typeof segment === "number")
        return unsupported("sparse-index", "Sparse or missing list indices cannot be edited safely.", [
          ...at,
          segment,
        ]);
      return Result.succeed({
        entry: undefined,
        parent,
        entries,
        indent,
        key: segment,
        prefix: [...at, segment],
        emptyFlowParent: false,
      });
    }
    const path = [...at, segment];
    const node = entry.member.value;
    if (node.kind === "alias") return aliasRefusal(doc, node, { path, rest: segments.slice(i + 1) });
    if (node.anchor && !definition)
      return unsupported("anchor-or-alias", "Anchors or aliases on the edited path.", path);
    if (node.kind === "tagged") return unsupported("tag-or-merge-key", "Tags on the edited path.", path);
    if (i + 1 === segments.length) return Result.succeed({ entry, parent, entries, indent });
    const flowMapping = node.kind === "mapping" && node.style === "flow";
    const nextKey = segments[i + 1];
    if (node.kind === "sequence" && node.style === "flow" && typeof nextKey === "number") {
      const item = node.items[nextKey]?.value;
      if (item?.kind === "alias")
        return aliasRefusal(doc, item, { path: [...path, nextKey], rest: segments.slice(i + 2) });
      if (item?.anchor && (!definition || operation !== "set"))
        return unsupported("anchor-or-alias", "An anchor is defined on the edited item.", [...path, nextKey]);
      if (i + 2 === segments.length && item?.kind === "scalar" && "keySpan" in entry.member)
        return Result.succeed({ flow: node, holder: entry, index: nextKey });
      return unsupported("flow-collection", "Cannot edit a nested flow collection.", path);
    }
    // Unset writes exactly `{}` when it removes the last key. Expand that placeholder, not arbitrary flow YAML.
    if (
      flowMapping &&
      doc.text.slice(node.anchor?.end ?? node.start, node.end).trimStart() === "{}" &&
      typeof nextKey === "string"
    ) {
      const item = "marker" in entry.member;
      return Result.succeed({
        entry: undefined,
        parent: entry,
        entries: [],
        key: nextKey,
        prefix: [...path, nextKey],
        indent: item ? entry.valueStart - entry.line.start : indent + 2,
        emptyFlowParent: item ? "item" : "key",
      });
    }
    if (flowMapping) return unsupported("flow-collection", "Flow collections on the edited path.", path);
    parent = entry;
    scope = node;
  }
  return unsupported("uncertain-syntax", "Empty edit path.", []);
};

export const explicitRefusal = (path: ValidationIssuePath) =>
  unsupported("uncertain-syntax", "Explicit mapping keys cannot be edited or moved safely.", path);

export const listItemsUnder = (
  doc: YamlDocument,
  node: Extract<YamlNode, { kind: "sequence"; style: "block" }>,
) => node.items.map((item) => geometry(doc, item));

export const nextLineComment = (doc: YamlDocument, entry: LocatedEntry) => {
  const node = entry.member.value;
  if ((node.anchor?.valueStart ?? node.start) < entry.line.end) return "";
  if ((node.kind === "mapping" || node.kind === "sequence") && node.style === "block") return "";
  const end = headerEnd(doc, node);
  const suffix = doc.text.slice(end, yamlLine(doc, end).contentEnd);
  return suffix.trimStart().startsWith("#") ? suffix : "";
};
