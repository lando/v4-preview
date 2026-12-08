import {
  type DocumentModel,
  type ItemNode,
  type ListNode,
  type MapNode,
  type ModelValue,
  type Node,
  type Path,
  type Trivia,
  modelValue,
} from "./yaml-document-model";

/** Where the model placed one mapping field or list item in the rendered text. */
export interface Located {
  readonly path: Path;
  readonly node: Node;
  /** Offset of the line holding the field's key or the item's `-` marker. */
  readonly lineStart: number;
  /** Offset of the key, or of the `-` marker. */
  readonly keyStart: number;
  /** Just past a field's `:`, or past an item's marker and its padding. */
  readonly valueStart: number;
  /** End of the entry's first line, including its line break. */
  readonly headerEnd: number;
  /** End of the subtree's last line, including its line break and any nested trailing comments. */
  readonly end: number;
  /** Ids of the comments from the entry's leading lines through its whole subtree. */
  readonly comments: ReadonlyArray<number>;
}

export interface RenderedDocument {
  readonly text: string;
  readonly value: ModelValue;
  readonly crlf: boolean;
  readonly finalNewline: boolean;
  /** Every entry in document order of its last line, keyed by `pathKey`. */
  readonly located: ReadonlyMap<string, Located>;
  /** Comments are numbered `# c0` .. `# c<count - 1>` in document order. */
  readonly commentCount: number;
}

export const pathKey = (path: Path): string => JSON.stringify(path);

const scalarText = (node: Extract<Node, { kind: "scalar" }>) => String(node.value);

/** Renders the model deterministically; comment ids follow document order. */
export const renderDocument = (document: DocumentModel): RenderedDocument => {
  const lines: string[] = [];
  const drafts: Array<{
    readonly path: Path;
    readonly node: Node;
    readonly line: number;
    readonly keyColumn: number;
    readonly valueColumn: number;
    readonly lastLine: number;
    readonly comments: ReadonlyArray<number>;
  }> = [];
  let commentCount = 0;
  const comment = () => `# c${commentCount++}`;
  const trivia = (lead: ReadonlyArray<Trivia>, indent: number) => {
    for (const kind of lead) lines.push(kind === "blank" ? "" : " ".repeat(indent) + comment());
  };
  const trailing = (count: number, indent: number) =>
    trivia(
      Array.from({ length: count }, () => "comment"),
      indent,
    );
  const inline = (present: boolean) => (present ? ` ${comment()}` : "");

  /** `head` is the text before the value (`key:` or a marker); `childIndent` is where nested lines start. */
  const value = (
    node: Node,
    head: string,
    separator: string,
    childIndent: number,
    path: Path,
    commented: boolean,
  ) => {
    switch (node.kind) {
      case "scalar":
        lines.push(head + separator + scalarText(node) + inline(commented));
        return;
      case "block":
        lines.push(head + separator + node.chomp + inline(commented));
        for (const line of node.lines) lines.push(" ".repeat(childIndent) + line);
        return;
      case "map":
        lines.push(head + (node.fields.length === 0 ? `${separator}{}` : "") + inline(commented));
        fields(node, childIndent, path, undefined);
        return;
      case "list":
        lines.push(head + (node.items.length === 0 ? `${separator}[]` : "") + inline(commented));
        items(node, childIndent, path);
        return;
      default:
        return node satisfies never;
    }
  };
  const record = (
    path: Path,
    node: Node,
    line: number,
    columns: readonly [number, number],
    firstComment: number,
  ) =>
    drafts.push({
      path,
      node,
      line,
      keyColumn: columns[0],
      valueColumn: columns[1],
      lastLine: lines.length - 1,
      comments: Array.from({ length: commentCount - firstComment }, (_, index) => firstComment + index),
    });
  /** A compact list item passes its marker as `firstPrefix`: the first field shares the marker's line. */
  function fields(map: MapNode, indent: number, path: Path, firstPrefix: string | undefined) {
    for (const [index, field] of map.fields.entries()) {
      const key = `k${index}`;
      const firstComment = commentCount;
      const sharesMarkerLine = index === 0 && firstPrefix !== undefined;
      if (!sharesMarkerLine) trivia(field.lead, indent);
      const prefix = sharesMarkerLine ? firstPrefix : " ".repeat(indent);
      const line = lines.length;
      value(field.node, `${prefix}${key}:`, " ", indent + 2, [...path, key], field.comment);
      record([...path, key], field.node, line, [indent, indent + key.length + 1], firstComment);
    }
    trailing(map.trailing, indent);
  }
  function items(list: ListNode, indent: number, path: Path) {
    for (const [index, item] of list.items.entries()) {
      const firstComment = commentCount;
      trivia(item.lead, indent);
      const marker = `${" ".repeat(indent)}-${" ".repeat(1 + list.pad)}`;
      const line = lines.length;
      const node: ItemNode = item.node;
      if (node.kind === "map" && node.fields.length > 0)
        fields(node, marker.length, [...path, index], marker);
      else value(node, marker, "", marker.length, [...path, index], item.comment);
      record([...path, index], node, line, [indent, marker.length], firstComment);
    }
    trailing(list.trailing, indent);
  }
  fields(document.root, 0, [], undefined);

  const ending = document.crlf ? "\r\n" : "\n";
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + ending.length;
  }
  const start = (line: number) => starts[line] ?? 0;
  const lineEnd = (line: number) =>
    start(line) +
    (lines[line]?.length ?? 0) +
    (line < lines.length - 1 || document.finalNewline ? ending.length : 0);
  return {
    text: lines.join(ending) + (document.finalNewline ? ending : ""),
    value: modelValue(document.root),
    crlf: document.crlf,
    finalNewline: document.finalNewline,
    located: new Map(
      drafts.map((draft) => [
        pathKey(draft.path),
        {
          path: draft.path,
          node: draft.node,
          lineStart: start(draft.line),
          keyStart: start(draft.line) + draft.keyColumn,
          valueStart: start(draft.line) + draft.valueColumn,
          headerEnd: lineEnd(draft.line),
          end: lineEnd(draft.lastLine),
          comments: draft.comments,
        },
      ]),
    ),
    commentCount,
  };
};
