import type { LandofileLayoutEntry } from "../schema/config-translate.ts";
import { isWellFormedUtf16 } from "../yaml/scalar-codec.ts";
import { LandofileEmitError } from "./errors.ts";

type Path = LandofileLayoutEntry["path"];
type KeyedValue = [string, unknown];

interface LayoutNotes {
  /** Undefined when the entry carries comments but does not place its key. */
  order: number | undefined;
  readonly above: string[];
  readonly below: string[];
  inline: string;
}

/** Notes by path, one map per path segment, so looking up a deep child never joins its long parent keys. */
interface LayoutNode {
  notes?: LayoutNotes;
  readonly children: Map<string | number, LayoutNode>;
}

export interface EmitLayout {
  readonly at: (path: Path) => LayoutNotes | undefined;
  readonly isRootSpaced: boolean;
}

// A comment is written verbatim, so anything that could end it would become YAML.
const checkedLine = (line: string): string => {
  if (!line.startsWith("#") || /[^\P{Cc}\t]|[\u2028\u2029]/u.test(line) || !isWellFormedUtf16(line))
    throw new LandofileEmitError({
      message: "A Landofile layout comment must start with # and stay on one line.",
    });
  return line;
};
const checkedBlock = (lines: readonly string[] = []): string[] =>
  lines.map((line) => (line === "" ? "" : checkedLine(line)));

/** `push(...lines)` runs out of stack on a file of nothing but comments. */
export const append = (lines: string[], added: readonly string[]): void => {
  for (const line of added) lines.push(line);
};

export const indexLayout = (layout: readonly LandofileLayoutEntry[]): EmitLayout => {
  const root: LayoutNode = { children: new Map() };
  const firstOrdered = layout.findIndex(({ path }) => path.length === 0);
  for (const [index, { path, above, inline, below }] of layout.entries()) {
    let node = root;
    for (const key of path) {
      const child = node.children.get(key) ?? { children: new Map() };
      node.children.set(key, child);
      node = child;
    }
    node.notes ??= { order: undefined, above: [], below: [], inline: "" };
    const entry = node.notes;
    if (index >= firstOrdered) entry.order ??= index;
    append(entry.above, checkedBlock(above));
    append(entry.below, checkedBlock(below));
    if (inline !== undefined) entry.inline += ` ${checkedLine(inline)}`;
  }
  return {
    at: (path) => path.reduce<LayoutNode | undefined>((node, key) => node?.children.get(key), root)?.notes,
    isRootSpaced: layout.some(({ path, above }) => path.length === 1 && above?.[0] === ""),
  };
};

export const hasComment = (notes: LayoutNotes | undefined): boolean =>
  notes !== undefined &&
  (notes.inline !== "" || [...notes.above, ...notes.below].some((line) => line !== ""));

export const writeLayoutBlock = (
  lines: string[],
  block: readonly string[] | undefined,
  pad: string,
): void => {
  for (const line of block ?? []) {
    if (line !== "") lines.push(pad + line);
    else if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
  }
};

/** Authored keys keep their order. Added one-line values follow the leading one-line values; added nested ones go last. */
export const orderByLayout = (
  entries: readonly KeyedValue[],
  orderOf: (key: string) => number | undefined,
  isNested: (value: unknown) => boolean,
): KeyedValue[] => {
  const orders = new Map(entries.map(([key]) => [key, orderOf(key)]));
  const added = entries
    .filter(([key]) => orders.get(key) === undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const authored = entries
    .filter(([key]) => orders.get(key) !== undefined)
    .sort(([a], [b]) => (orders.get(a) ?? 0) - (orders.get(b) ?? 0));
  const nestedStart = authored.findIndex(([, value]) => isNested(value));
  const split = nestedStart < 0 ? authored.length : nestedStart;
  return [
    ...authored.slice(0, split),
    ...added.filter(([, value]) => !isNested(value)),
    ...authored.slice(split),
    ...added.filter(([, value]) => isNested(value)),
  ];
};

/** The block scalar the Lando 4 reader reads back as exactly `value`, or undefined when it needs quotes. */
export const blockTextLines = (value: unknown): readonly [header: string, ...body: string[]] | undefined => {
  if (typeof value !== "string" || !value.includes("\n") || !isWellFormedUtf16(value)) return undefined;
  if (/^[ \t\n]|\n\n$|[^\P{Cc}\t\n]|[\u2028\u2029\ufeff\ufffe\uffff]/u.test(value)) return undefined;
  const isClipped = value.endsWith("\n");
  const body = (isClipped ? value.slice(0, -1) : value).split("\n");
  if (body.some((line) => line !== "" && line.trim() === "")) return undefined;
  return [isClipped ? "|" : "|-", ...body];
};
