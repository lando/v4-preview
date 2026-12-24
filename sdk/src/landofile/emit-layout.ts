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

export const indexLayout = (layout: readonly LandofileLayoutEntry[]): EmitLayout => {
  const notes = new Map<string, LayoutNotes>();
  const firstOrdered = layout.findIndex(({ path }) => path.length === 0);
  for (const [index, { path, above, inline, below }] of layout.entries()) {
    const key = JSON.stringify(path);
    const entry = notes.get(key) ?? { order: undefined, above: [], below: [], inline: "" };
    if (index >= firstOrdered) entry.order ??= index;
    entry.above.push(...checkedBlock(above));
    entry.below.push(...checkedBlock(below));
    if (inline !== undefined) entry.inline += ` ${checkedLine(inline)}`;
    notes.set(key, entry);
  }
  return {
    at: (path) => notes.get(JSON.stringify(path)),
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
  const added = entries
    .filter(([key]) => orderOf(key) === undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const authored = entries
    .filter(([key]) => orderOf(key) !== undefined)
    .sort(([a], [b]) => (orderOf(a) ?? 0) - (orderOf(b) ?? 0));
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
