import { Arbitrary, Schema } from "effect";
import { type ModelValue, type Path, SCALARS, type Scalar } from "./yaml-document-model";
import { type Located, type RenderedDocument, pathKey } from "./yaml-document-render";

/** An edit drawn from the model; paths name entries the model rendered. */
export type Operation =
  | { readonly tag: "set-value"; readonly path: Path; readonly value: Scalar }
  | { readonly tag: "add-field"; readonly map: Path; readonly value: ModelValue }
  | { readonly tag: "replace-item"; readonly path: Path; readonly value: ModelValue }
  | { readonly tag: "append"; readonly list: Path; readonly value: ModelValue }
  | { readonly tag: "unset-field"; readonly path: Path }
  | { readonly tag: "unset-item"; readonly path: Path };

/** What the model says a supported edit must produce, independent of the editor and its path helpers. */
export interface EditExpectation {
  readonly operation: "set" | "unset";
  /** The path handed to the editor; an append addresses the index one past the end. */
  readonly path: Path;
  readonly value?: ModelValue;
  readonly expectedTree: ModelValue;
  /** The only bytes the edit may change; an insertion is an empty span at its insertion point. */
  readonly span: { readonly start: number; readonly end: number };
  /** Comments owned by the edited or removed entry, which need not survive. */
  readonly replacedComments: ReadonlySet<number>;
}

export const ADDED_KEY = "added";
const MAPPINGS: ReadonlyArray<ModelValue> = [{ n0: "w1" }, { n0: 7, n1: "w2" }, { n0: { n1: "w1" } }];

const isList = (value: ModelValue | undefined): value is ReadonlyArray<ModelValue> => Array.isArray(value);
const isMapping = (value: ModelValue | undefined): value is { readonly [key: string]: ModelValue } =>
  typeof value === "object" && !Array.isArray(value);

/** Replaces (or, when `change` returns `undefined`, removes) the value at `path`. */
const edit = (
  value: ModelValue | undefined,
  path: Path,
  change: (old: ModelValue | undefined) => ModelValue | undefined,
): ModelValue | undefined => {
  const [segment, ...rest] = path;
  if (segment === undefined) return change(value);
  if (isList(value) && typeof segment === "number") {
    const child = edit(value[segment], rest, change);
    if (child === undefined) return value.filter((_, index) => index !== segment);
    return segment === value.length
      ? [...value, child]
      : value.map((old, index) => (index === segment ? child : old));
  }
  if (isMapping(value) && typeof segment === "string") {
    const child = edit(value[segment], rest, change);
    const { [segment]: _removed, ...others } = value;
    return child === undefined ? others : { ...value, [segment]: child };
  }
  throw new Error(`The model has no ${pathKey(path)} under ${JSON.stringify(value)}`);
};

const childrenOf = (document: RenderedDocument, parent: Path): ReadonlyArray<Located> =>
  [...document.located.values()].filter(
    (entry) =>
      entry.path.length === parent.length + 1 && pathKey(entry.path.slice(0, -1)) === pathKey(parent),
  );

const locate = (document: RenderedDocument, path: Path): Located => {
  const found = document.located.get(pathKey(path));
  if (found === undefined) throw new Error(`The model rendered no entry at ${pathKey(path)}`);
  return found;
};

/** The model-authorized span for removing `entry`, a child of `parent`. */
const removalSpan = (document: RenderedDocument, parent: Path, entry: Located) => {
  const siblings = childrenOf(document, parent);
  const compactItemField = typeof parent.at(-1) === "number" && typeof entry.path.at(-1) === "string";
  // A compact item's first field shares the marker line: the marker moves onto the next field's key.
  if (compactItemField && siblings[0] === entry) {
    const next = siblings[1];
    if (next !== undefined) return { start: entry.lineStart, end: next.keyStart };
    return { start: locate(document, parent).valueStart, end: entry.end };
  }
  // The only child leaves an empty `{}` or `[]` on its parent's line.
  if (siblings.length === 1 && parent.length > 0)
    return { start: locate(document, parent).valueStart, end: entry.end };
  // Removing the last line of a file without a final newline also removes the line break before it.
  const atUnterminatedEnd =
    !document.finalNewline && entry.end === document.text.length && entry.lineStart > 0;
  const ending = document.crlf ? "\r\n" : "\n";
  return { start: atUnterminatedEnd ? entry.lineStart - ending.length : entry.lineStart, end: entry.end };
};

const insertionAfterLast = (document: RenderedDocument, parent: Path) => {
  const point = childrenOf(document, parent).at(-1)?.end ?? 0;
  return { start: point, end: point };
};

export const expectationFor = (document: RenderedDocument, operation: Operation): EditExpectation => {
  const none = new Set<number>();
  switch (operation.tag) {
    case "set-value":
    case "replace-item": {
      const entry = locate(document, operation.path);
      return {
        operation: "set",
        path: operation.path,
        value: operation.value,
        expectedTree: edit(document.value, operation.path, () => operation.value) ?? {},
        span: { start: entry.lineStart, end: entry.end },
        replacedComments: new Set(entry.comments),
      };
    }
    case "add-field": {
      const path = [...operation.map, ADDED_KEY];
      const holder = operation.map.length === 0 ? undefined : locate(document, operation.map);
      return {
        operation: "set",
        path,
        value: operation.value,
        expectedTree: edit(document.value, path, () => operation.value) ?? {},
        span:
          holder?.node.kind === "map" && holder.node.fields.length === 0
            ? { start: holder.valueStart, end: holder.headerEnd }
            : insertionAfterLast(document, operation.map),
        replacedComments: none,
      };
    }
    case "append": {
      const items = childrenOf(document, operation.list).length;
      const path = [...operation.list, items];
      const list = locate(document, operation.list);
      return {
        operation: "set",
        path,
        value: operation.value,
        expectedTree: edit(document.value, path, () => operation.value) ?? {},
        // An empty `[]` becomes a block list: its field line from the `:` on is rewritten.
        span:
          items === 0
            ? { start: list.valueStart, end: list.headerEnd }
            : insertionAfterLast(document, operation.list),
        replacedComments: none,
      };
    }
    case "unset-field":
    case "unset-item": {
      const entry = locate(document, operation.path);
      return {
        operation: "unset",
        path: operation.path,
        expectedTree: edit(document.value, operation.path, () => undefined) ?? {},
        span: removalSpan(document, operation.path.slice(0, -1), entry),
        replacedComments: new Set(entry.comments),
      };
    }
    default:
      return operation satisfies never;
  }
};

/** Remove a container's only child and populate it again, or add and remove a root field. */
export const cycleFor = (document: RenderedDocument, index: number) => {
  const singletons = [...document.located.values()].filter(
    ({ node }) =>
      (node.kind === "map" && node.fields.length === 1) || (node.kind === "list" && node.items.length === 1),
  );
  const holder = singletons.length === 0 ? undefined : singletons[index % singletons.length];
  const path = holder === undefined ? [ADDED_KEY] : [...holder.path, holder.node.kind === "map" ? "k0" : 0];
  const first = expectationFor(
    document,
    holder === undefined
      ? { tag: "add-field", map: [], value: 7 }
      : { tag: holder.node.kind === "map" ? "unset-field" : "unset-item", path },
  );
  return {
    kind: holder?.node.kind ?? "root",
    compact: typeof holder?.path.at(-1) === "number",
    first,
    second: {
      operation: holder === undefined ? ("unset" as const) : ("set" as const),
      path,
      value: 7 as const,
      expectedTree: edit(first.expectedTree, path, () => (holder === undefined ? undefined : 7)) ?? {},
      replacedComments: first.replacedComments,
    },
  };
};

type Candidate = (scalar: Scalar, mapping: ModelValue) => Operation;

const candidates = (document: RenderedDocument): ReadonlyArray<Candidate> => {
  const entries = [...document.located.values()];
  const own = entries.flatMap(({ path, node }): Candidate[] =>
    typeof path.at(-1) === "string"
      ? [(value) => ({ tag: "set-value", path, value }), () => ({ tag: "unset-field", path })]
      : [
          (_, value) => ({ tag: "replace-item", path, value }),
          () => ({ tag: "unset-item", path }),
          ...(node.kind === "scalar"
            ? [(value: Scalar): Operation => ({ tag: "set-value", path, value })]
            : []),
        ],
  );
  const containers = [
    { path: [], kind: "map" as const },
    ...entries.map(({ path, node }) => ({ path, kind: node.kind })),
  ];
  const inside = containers.flatMap(({ path, kind }): Candidate[] => {
    switch (kind) {
      case "map":
        return [
          (value) => ({ tag: "add-field", map: path, value }),
          (_, value) => ({ tag: "add-field", map: path, value }),
        ];
      case "list":
        return [
          (value) => ({ tag: "append", list: path, value }),
          (_, value) => ({ tag: "append", list: path, value }),
        ];
      case "scalar":
      case "block":
        return [];
      default:
        return kind satisfies never;
    }
  });
  return [...own, ...inside];
};

const upTo = (maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })));

/**
 * Picks an operation independently of the document, so shrinking the document keeps the choice;
 * `index` wraps around the document's candidate operations.
 */
export const operationChoice = Arbitrary.all({
  index: upTo(255),
  scalar: Arbitrary.schema(Schema.Literals(SCALARS)),
  mapping: upTo(MAPPINGS.length - 1),
});
export type OperationChoice = typeof operationChoice extends Arbitrary.Arbitrary<infer A> ? A : never;

/** One supported operation on an entry, a mapping, or a list the model rendered. */
export const chooseOperation = (document: RenderedDocument, choice: OperationChoice): Operation => {
  const options = candidates(document);
  const chosen = options[choice.index % options.length];
  if (chosen === undefined) throw new Error("The model always offers an operation on the root mapping.");
  return chosen(choice.scalar, MAPPINGS[choice.mapping] ?? {});
};
