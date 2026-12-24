import type { LandofileLayoutEntry } from "../schema/config-translate.ts";
import { LANDOFILE_YAML_POLICY, type YamlNode, type YamlSpan, readYamlDocument } from "../yaml/reader.ts";
import { append } from "./emit-layout.ts";
import type { LegacyDocument, LegacyNode } from "./legacy/contract.ts";

type Path = LandofileLayoutEntry["path"];
/** One mapping entry or list item. `isMerge` marks `<<` and everything under it, which has no output path. */
type Entry = YamlSpan & { readonly path: Path; readonly isMerge: boolean };
type Notes = { readonly path: Path; readonly above: string[]; inline?: string; readonly below: string[] };
type PlacedEntry = Entry & {
  readonly index: number;
  readonly column: number;
  readonly parent: PlacedEntry | undefined;
  readonly notes: Notes;
  /** For a merge entry, the next entry of the mapping that holds the `<<`. */
  heir?: PlacedEntry | undefined;
};
interface View {
  readonly text: string;
  /** In source order, each container directly before its first child. */
  readonly entries: readonly Entry[];
  /** Scalar text, where `#` is not a comment and a blank line is not a separator. In source order, never overlapping. */
  readonly opaque: readonly YamlSpan[];
}

const startsWith = (path: Path, prefix: Path): boolean => prefix.every((key, index) => key === path[index]);

/** The entry and the ones that contain it, innermost first. */
function* lineage(entry: PlacedEntry | undefined): Generator<PlacedEntry> {
  for (let at = entry; at; at = at.parent) yield at;
}

const mappingAround = (merge: PlacedEntry): PlacedEntry | undefined =>
  lineage(merge).find(({ isMerge }) => !isMerge);

const placeEntries = (text: string, entries: readonly Entry[]): PlacedEntry[] => {
  const placed: PlacedEntry[] = [];
  const open: PlacedEntry[] = [];
  let lineStart = 0;
  let lineEnd = text.indexOf("\n");
  for (const [index, entry] of entries.entries()) {
    while (lineEnd >= 0 && lineEnd < entry.start) {
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf("\n", lineStart);
    }
    const depth = entry.path.length;
    const column = entry.start - lineStart;
    const notes = { path: entry.path, above: [], below: [] };
    const next = { ...entry, index, column, parent: open[depth - 2], notes };
    open[depth - 1] = next;
    placed.push(next);
  }
  const following = new Map<PlacedEntry | undefined, PlacedEntry>();
  for (const entry of placed.toReversed()) {
    if (entry.isMerge) entry.heir = following.get(mappingAround(entry));
    else following.set(entry.parent, entry);
  }
  return placed;
};

const extractLayout = ({ text, entries: sourceEntries, opaque }: View): LandofileLayoutEntry[] => {
  const root: Notes = { path: [], above: [], below: [] };
  const entries = placeEntries(text, sourceEntries);

  // Offsets are asked for in ascending order, so one pass over the spans answers all of them.
  let span = 0;
  const isOpaque = (offset: number): boolean => {
    while ((opaque[span]?.end ?? Number.POSITIVE_INFINITY) <= offset) span++;
    return (opaque[span]?.start ?? Number.POSITIVE_INFINITY) <= offset;
  };

  // A merge entry has no output path, so its comments go to the next real entry of the same mapping.
  const placeAbove = (entry: PlacedEntry, lines: readonly string[]): void => {
    const target = entry.isMerge ? entry.heir : entry;
    if (!target) {
      append((mappingAround(entry)?.notes ?? root).below, lines);
      return;
    }
    // The Lando 4 reader rejects a bare `- # note`, so an item's first key passes its comments to the item.
    const { parent } = target;
    const isFirstKey = typeof parent?.path.at(-1) === "number" && parent.index === target.index - 1;
    append((isFirstKey ? parent : target).notes.above, lines);
  };

  let index = 0;
  let pending: string[] = [];
  let offset = 0;
  for (const row of text.split(/(?<=\n|\r(?!\n))/u)) {
    const start = offset;
    const line = row.replace(/[\r\n]+$/u, "");
    const end = start + line.length;
    offset += row.length;
    const first = index;
    while ((entries[index]?.start ?? Number.POSITIVE_INFINITY) < end) index++;
    const previous = entries[index - 1];
    const next = entries[index];
    const firstOnLine = index > first ? entries[first] : undefined;
    if (firstOnLine && pending.length > 0) {
      const documentEnd = first === 0 ? pending.lastIndexOf("") + 1 : 0;
      append(root.above, pending.slice(0, documentEnd));
      placeAbove(firstOnLine, pending.slice(documentEnd));
      pending = [];
    }
    if (!line.trim()) {
      if (!isOpaque(start) && pending.at(-1) !== "" && (first > 0 || pending.length > 0)) pending.push("");
      continue;
    }
    const hash = [...line.matchAll(/(?<=^|[\s,[\]{}])#/gu)].find(
      (match) => !isOpaque(start + match.index),
    )?.index;
    if (hash === undefined) continue;
    const note = line
      .slice(hash)
      .trimEnd()
      .replace(/[^\P{Cc}\t]|[\u2028\u2029]/gu, " ");
    if (note.startsWith("# yaml-language-server:")) continue;
    if (line.slice(0, hash).trim()) {
      // A line that starts no entry can still close some; the comment belongs to the outermost.
      const owner = firstOnLine
        ? (entries.slice(first, index).find((entry) => entry.end <= end) ?? previous)
        : ([...lineage(previous)].findLast((entry) => entry.end > start && entry.end <= end) ?? previous);
      if (!owner) pending.push(note);
      else if (owner.isMerge) placeAbove(owner, [note]);
      else if (owner.notes.inline !== undefined) owner.notes.above.push(note);
      else owner.notes.inline = note;
      continue;
    }
    const indent = line.search(/\S/u);
    const dedents = !next || (previous && next.column < previous.column && indent > next.column);
    if (previous && dedents && !pending.some((held) => held !== "")) {
      const container =
        lineage(previous).find((entry) => !entry.isMerge && entry.column < indent)?.notes ?? root;
      if (!next || !startsWith(next.path.slice(0, -1), container.path)) {
        append(container.below, [...pending, note]);
        pending = [];
        continue;
      }
    }
    pending.push(note);
  }
  append(root.below, pending.at(-1) === "" ? pending.slice(0, -1) : pending);
  return [root, ...entries.filter(({ isMerge }) => !isMerge).map(({ notes }) => notes)].map(
    ({ path, above, inline, below }) => ({
      path,
      ...(above.length > 0 ? { above } : {}),
      ...(inline === undefined ? {} : { inline }),
      ...(below.length > 0 ? { below } : {}),
    }),
  );
};

/** Blank lines that `|` and `|-` discard are separators, not text. `|+` keeps them. */
const blockBody = (text: string, header: string, { start, end }: YamlSpan): YamlSpan => ({
  start,
  end: /^[|>][1-9]?\+/u.test(header) ? end : start + text.slice(start, end).trimEnd().length,
});

/** The comments, blank lines and key order of a Lando 3 file, by source path. */
export const legacyLandofileLayout = (text: string, document: LegacyDocument): LandofileLayoutEntry[] => {
  const entries: Entry[] = [];
  const opaque: YamlSpan[] = [];
  const add = (node: LegacyNode, { path, start, isMerge }: Omit<Entry, "end">): number => {
    const index = entries.push({ path, start, end: start, isMerge }) - 1;
    const end = walk(node, path, isMerge);
    entries[index] = { path, start, end, isMerge };
    return end;
  };
  // A flow collection's span stops at its last child, before the closing bracket.
  const closed = (end: number): number => {
    const closer = /(?:[\s,]|#.*\n)*[\]}]/uy;
    closer.lastIndex = end;
    return closer.test(text) ? closer.lastIndex : end;
  };
  const walk = (node: LegacyNode, path: Path, isMerge: boolean): number => {
    const start = node.span.start.offset;
    let end = node.span.end.offset;
    if (node.kind === "mapping" && node.entries.length > 0) {
      for (const { key, projectedKey, value } of node.entries) {
        opaque.push({ start: key.span.start.offset, end: key.span.end.offset });
        end = add(value, {
          path: [...path, projectedKey ?? "<<"],
          start: key.span.start.offset,
          isMerge: isMerge || projectedKey === undefined,
        });
      }
      return closed(end);
    }
    if (node.kind === "sequence" && node.items.length > 0) {
      const isBlock = text[start] === "-";
      const dash = isBlock ? start - (text.lastIndexOf("\n", start - 1) + 1) : 0;
      for (const [index, item] of node.items.entries()) {
        let itemStart = item.span.start.offset;
        if (isBlock) {
          // The item's span starts at its value, which can follow the dash by a tag, an anchor or a line.
          let line = text.lastIndexOf("\n", itemStart - 1) + 1;
          while (line > start && text[line + dash] !== "-") line = text.lastIndexOf("\n", line - 2) + 1;
          itemStart = Math.max(start, line + dash);
        }
        end = add(item, { path: [...path, index], start: itemStart, isMerge });
      }
      return closed(end);
    }
    if (node.kind === "scalar" && (node.style === "literal" || node.style === "folded")) {
      const body = text.indexOf("\n", start) + 1;
      if (body > 0) opaque.push(blockBody(text, text.slice(start, body), { start: body, end }));
    } else opaque.push({ start, end });
    return end;
  };
  if (document.root) walk(document.root, [], false);
  return extractLayout({ text, entries, opaque });
};

/** The comments, blank lines and key order of a Lando 4 file. Throws `YamlReadError` when it does not parse. */
export const readLandofileLayout = (text: string): LandofileLayoutEntry[] => {
  const entries: Entry[] = [];
  const opaque: YamlSpan[] = [];
  const walk = (node: YamlNode, path: Path, isMerge: boolean): void => {
    if (node.kind === "mapping") {
      for (const { key, keySpan, value, merge, explicit } of node.entries) {
        const child = [...path, key];
        const isMerged = isMerge || merge;
        entries.push({
          path: child,
          start: explicit?.start ?? keySpan.start,
          end: value.end,
          isMerge: isMerged,
        });
        opaque.push(keySpan);
        walk(value, child, isMerged);
      }
    } else if (node.kind === "sequence") {
      for (const [index, { marker, value }] of node.items.entries()) {
        entries.push({
          path: [...path, index],
          start: marker?.start ?? value.start,
          end: value.end,
          isMerge,
        });
        walk(value, [...path, index], isMerge);
      }
    } else if (node.kind === "tagged") {
      if (node.mode === "wrap" && node.payload) walk(node.payload, path, isMerge);
    } else if (node.kind === "scalar" && (node.style === "literal" || node.style === "folded")) {
      opaque.push(blockBody(text, text.slice(node.header.start, node.header.end), node.content));
    } else opaque.push({ start: node.start, end: node.end });
  };
  walk(readYamlDocument(text, LANDOFILE_YAML_POLICY).root, [], false);
  return extractLayout({ text, entries, opaque });
};
