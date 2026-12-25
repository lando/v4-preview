import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import {
  type YamlBlockItem,
  type YamlDocument,
  type YamlEntry,
  type YamlLine,
  type YamlMapping,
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
import { headerEnd } from "./yaml-value-header.ts";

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
/** A populated single-line mapping on the edited path, to rewrite as block children before the edit. */
export interface FlowMappingTarget {
  readonly mapping: YamlMapping;
  readonly path: ValidationIssuePath;
  readonly holder: LocatedEntry;
  readonly indent: number;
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

const memberStart = (member: Member): number =>
  "keySpan" in member ? (member.explicit?.start ?? member.keySpan.start) : member.marker.start;

const geometry = (doc: YamlDocument, member: Member, marker?: YamlSpan): LocatedEntry => {
  const start = memberStart(member);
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

type LocatedEdit =
  | FlowMappingTarget
  | {
      readonly entry: LocatedEntry;
      readonly path: ValidationIssuePath;
      readonly soleChildOf: LocatedEntry | undefined;
      readonly followingField: YamlEntry | undefined;
    }
  | {
      readonly entry: undefined;
      readonly insert: number | LocatedEntry;
      readonly indent: number;
      readonly key: string;
      readonly prefix: ValidationIssuePath;
    };

export const locateYamlEdit = (
  doc: YamlDocument,
  segments: ValidationIssuePath,
  operation: "set" | "unset" | "append",
  definition = false,
): Result.Result<LocatedEdit | FlowListTarget, UnsupportedEdit> => {
  let scope: YamlNode = doc.root;
  let parent: Member | undefined;
  let flowMapping: FlowMappingTarget | undefined;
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
    const first = members[0];
    const member = child && ("keySpan" in child || child.marker !== undefined) ? child : undefined;
    if (!member) {
      if (typeof segment === "number")
        return unsupported("sparse-index", "Sparse or missing list indices cannot be edited safely.", [
          ...at,
          segment,
        ]);
      if (flowMapping && operation !== "unset") return Result.succeed(flowMapping);
      const last = members.at(-1);
      const basis = first ?? parent;
      const start = basis && memberStart(basis);
      const line = start === undefined ? undefined : yamlLine(doc, start);
      return Result.succeed({
        entry: undefined,
        insert: last ? geometry(doc, last).regionEnd : (line?.end ?? doc.text.length),
        indent: start === undefined || line === undefined ? 0 : start - line.start + (first ? 0 : 2),
        key: segment,
        prefix: [...at, segment],
      });
    }
    const path = [...at, segment];
    const node = member.value;
    if (node.kind === "alias") return aliasRefusal(doc, node, { path, rest: segments.slice(i + 1) });
    if (node.anchor && !definition)
      return unsupported("anchor-or-alias", "Anchors or aliases on the edited path.", path);
    if (node.kind === "tagged") return unsupported("tag-or-merge-key", "Tags on the edited path.", path);
    if (i + 1 === segments.length || (operation === "set" && node.kind === "scalar" && node.value === null)) {
      if (flowMapping) return Result.succeed(flowMapping);
      const marker = first === member && parent && "marker" in parent ? parent.marker : undefined;
      const entry = geometry(doc, member, marker);
      const following = operation === "unset" && entry.marker !== undefined ? members[1] : undefined;
      return Result.succeed({
        entry,
        path,
        soleChildOf:
          operation === "unset" && members.length === 1 && parent ? geometry(doc, parent) : undefined,
        followingField: following && "keySpan" in following ? following : undefined,
      });
    }
    const nextKey = segments[i + 1];
    if (node.kind === "sequence" && node.style === "flow" && typeof nextKey === "number") {
      const item = node.items[nextKey]?.value;
      if (item?.kind === "alias")
        return aliasRefusal(doc, item, { path: [...path, nextKey], rest: segments.slice(i + 2) });
      if (item?.anchor && (!definition || operation !== "set"))
        return unsupported("anchor-or-alias", "An anchor is defined on the edited item.", [...path, nextKey]);
      if (i + 2 === segments.length && item?.kind === "scalar" && "keySpan" in member)
        return flowMapping
          ? Result.succeed(flowMapping)
          : Result.succeed({ flow: node, holder: geometry(doc, member), index: nextKey });
      return unsupported("flow-collection", "Cannot edit a nested flow collection.", path);
    }
    if (node.kind === "mapping" && node.style === "flow" && !flowMapping) {
      const holder = geometry(doc, member);
      const indent = "marker" in member ? holder.valueStart - holder.line.start : holder.indent + 2;
      if (node.entries.length > 0) flowMapping = { mapping: node, path, holder, indent };
      else if (typeof nextKey === "string")
        return Result.succeed({
          entry: undefined,
          insert: holder,
          key: nextKey,
          prefix: [...path, nextKey],
          indent,
        });
    }
    parent = member;
    scope = node;
  }
  return unsupported("uncertain-syntax", "Empty edit path.", []);
};

export const explicitRefusal = (path: ValidationIssuePath) =>
  unsupported("uncertain-syntax", "Explicit mapping keys cannot be edited or moved safely.", path);

export const listAppendSite = (
  doc: YamlDocument,
  node: Extract<YamlNode, { kind: "sequence"; style: "block" }>,
) => {
  const first = node.items[0];
  const last = node.items.at(-1);
  if (!first || !last) return undefined;
  return {
    marker: doc.text.slice(yamlLine(doc, first.marker.start).start, first.marker.end),
    offset: geometry(doc, last).regionEnd,
  };
};

export const nextLineComment = (doc: YamlDocument, entry: LocatedEntry) => {
  const node = entry.member.value;
  if ((node.anchor?.valueStart ?? node.start) < entry.line.end) return "";
  if ((node.kind === "mapping" || node.kind === "sequence") && node.style === "block") return "";
  const end = headerEnd(doc, node);
  const suffix = doc.text.slice(end, yamlLine(doc, end).contentEnd);
  return suffix.trimStart().startsWith("#") ? suffix : "";
};
