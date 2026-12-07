import { Arbitrary, Schema } from "effect";

/**
 * A model of Landofile-shaped YAML for property tests. The model, not the editor under test, decides what
 * the document means (`ModelValue`), where every node sits (`Located`), and which comments it owns.
 */
export type Scalar = "w1" | "w2" | 7 | 42;
export type Trivia = "blank" | "comment";
export type Chomp = "|" | "|-" | "|+";
export type Path = ReadonlyArray<string | number>;

export type Node =
  | { readonly kind: "scalar"; readonly value: Scalar }
  | { readonly kind: "block"; readonly chomp: Chomp; readonly lines: ReadonlyArray<string> }
  | MapNode
  | ListNode;
export interface MapNode {
  readonly kind: "map";
  readonly fields: ReadonlyArray<Entry<Node>>;
  readonly trailing: number;
}
export interface ListNode {
  readonly kind: "list";
  /** Extra spaces after each `-` marker. */
  readonly pad: 0 | 2;
  /** No items renders the one-line `[]`. */
  readonly items: ReadonlyArray<Entry<ItemNode>>;
  readonly trailing: number;
}
export type ItemNode = Exclude<Node, ListNode>;
/** A mapping field (keyed `k<index>`) or a list item; `comment` is the trailing comment on its first line. */
export interface Entry<N> {
  readonly lead: ReadonlyArray<Trivia>;
  readonly comment: boolean;
  readonly node: N;
}
export interface DocumentModel {
  readonly root: MapNode;
  readonly crlf: boolean;
  readonly finalNewline: boolean;
}

export type ModelValue = Scalar | string | ReadonlyArray<ModelValue> | { readonly [key: string]: ModelValue };

export const SCALARS = ["w1", "w2", 7, 42] as const;
// Block content lines that start with `#` are data, never comments; comments are spelled `# c<id>`.
const BLOCK_LINES = ["d1", "# d2", "d3 # d4"] as const;

const literal = <const L extends ReadonlyArray<string | number | boolean>>(values: L) =>
  Arbitrary.schema(Schema.Literals(values));
const upTo = (maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })));
const trivia = Arbitrary.array(literal(["blank", "comment"]), { maxLength: 2 });
const scalarNode = literal(SCALARS).pipe(Arbitrary.map((value): ItemNode => ({ kind: "scalar", value })));
const blockNode = Arbitrary.all({
  chomp: literal(["|", "|-", "|+"]),
  lines: Arbitrary.array(literal(BLOCK_LINES), { minLength: 1, maxLength: 2 }),
}).pipe(Arbitrary.map((block): ItemNode => ({ kind: "block", ...block })));
const entry = <N>(node: Arbitrary.Arbitrary<N>) =>
  Arbitrary.all({ lead: trivia, comment: literal([false, true]), node });

const mapNode = (field: Arbitrary.Arbitrary<Node>): Arbitrary.Arbitrary<MapNode> =>
  Arbitrary.all({
    fields: Arbitrary.array(entry(field), { minLength: 1, maxLength: 3 }),
    trailing: upTo(1),
  }).pipe(Arbitrary.map((map) => ({ kind: "map" as const, ...map })));

const listNode = (item: Arbitrary.Arbitrary<ItemNode>): Arbitrary.Arbitrary<ListNode> =>
  Arbitrary.all({
    pad: literal([0, 2]),
    items: Arbitrary.array(entry(item), { maxLength: 3 }),
    trailing: upTo(1),
  }).pipe(Arbitrary.map((list) => ({ kind: "list" as const, ...list })));

const choose = <A>(first: Arbitrary.Arbitrary<A>, ...rest: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  upTo(rest.length).pipe(Arbitrary.flatMap((index) => rest[index - 1] ?? first));

// Two nesting levels below the root, precompiled: `flatMap` re-evaluates its callback while shrinking.
const leaf = choose<ItemNode>(scalarNode, blockNode);
const nested = choose<Node>(scalarNode, blockNode, mapNode(leaf), listNode(leaf));
const nestedItem = choose<ItemNode>(scalarNode, blockNode, mapNode(leaf));
const field = choose<Node>(scalarNode, blockNode, mapNode(nested), listNode(nestedItem));

export const documentModel: Arbitrary.Arbitrary<DocumentModel> = Arbitrary.all({
  root: Arbitrary.all({
    fields: Arbitrary.array(entry(field), { minLength: 1, maxLength: 4 }),
    trailing: upTo(1),
  }).pipe(Arbitrary.map((map): MapNode => ({ kind: "map", ...map }))),
  crlf: literal([false, true]),
  finalNewline: literal([true, false]),
}).pipe(Arbitrary.map(normalize));

const walk = (node: Node): ReadonlyArray<Node> => {
  switch (node.kind) {
    case "scalar":
    case "block":
      return [node];
    case "map":
      return [node, ...node.fields.flatMap((field) => walk(field.node))];
    case "list":
      return [node, ...node.items.flatMap((item) => walk(item.node))];
    default:
      return node satisfies never;
  }
};

/**
 * Keeps generated documents inside what the model can compute without reading the editor's output:
 * a `|+` scalar keeps trailing blank lines and a final block scalar's line break depends on the file's last
 * newline, so `|+` only appears without blank lines and block scalars only in files that end with a newline.
 * A compact item's first field shares the marker line, so the item carries its leading trivia and comment.
 * An empty `[]` list has no trailing comments.
 */
function normalize(document: DocumentModel): DocumentModel {
  const all = [document.root, ...document.root.fields.flatMap((field) => walk(field.node))];
  const hasBlank = all.some(
    (node) =>
      (node.kind === "map" && node.fields.some((field) => field.lead.includes("blank"))) ||
      (node.kind === "list" && node.items.some((item) => item.lead.includes("blank"))),
  );
  const fixItem = (node: ItemNode): ItemNode => {
    switch (node.kind) {
      case "scalar":
        return node;
      case "block":
        return hasBlank && node.chomp === "|+" ? { ...node, chomp: "|" } : node;
      case "map":
        return fixMap(node);
      default:
        return node satisfies never;
    }
  };
  // Comments after `[]` would sit deeper than the field with nothing to belong to.
  const fixNode = (node: Node): Node =>
    node.kind === "list"
      ? { ...node, items: node.items.map(fixEntry), trailing: node.items.length === 0 ? 0 : node.trailing }
      : fixItem(node);
  const fixMap = (map: MapNode): MapNode => ({
    ...map,
    fields: map.fields.map((field) => ({ ...field, node: fixNode(field.node) })),
  });
  const fixEntry = (item: Entry<ItemNode>): Entry<ItemNode> => {
    const node = fixItem(item.node);
    return node.kind === "map"
      ? {
          lead: item.lead,
          comment: false,
          node: { ...node, fields: node.fields.map((f, index) => (index === 0 ? { ...f, lead: [] } : f)) },
        }
      : { ...item, node };
  };
  return {
    root: fixMap(document.root),
    crlf: document.crlf,
    finalNewline: document.finalNewline || all.some((node) => node.kind === "block"),
  };
}

export const modelValue = (node: Node): ModelValue => {
  switch (node.kind) {
    case "scalar":
      return node.value;
    case "block":
      return node.lines.join("\n") + (node.chomp === "|-" ? "" : "\n");
    case "map":
      return Object.fromEntries(node.fields.map((field, index) => [`k${index}`, modelValue(field.node)]));
    case "list":
      return node.items.map((item) => modelValue(item.node));
    default:
      return node satisfies never;
  }
};
