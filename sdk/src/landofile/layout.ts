import type { LandofileLayoutEntry } from "../schema/config-translate.ts";
import { LANDOFILE_YAML_POLICY, type YamlNode, type YamlSpan, readYamlDocument } from "../yaml/reader.ts";
import type { LegacyDocument, LegacyNode } from "./legacy/contract.ts";

type Path = LandofileLayoutEntry["path"];
/** One mapping entry or list item. `mergedInto` is the mapping that holds the `<<` this entry sits under. */
type Entry = YamlSpan & { readonly path: Path; readonly mergedInto: Path | undefined };
type Notes = { above: string[]; inline?: string; below: string[] };
interface View {
  readonly text: string;
  /** In source order, each container directly before its first child. */
  readonly entries: readonly Entry[];
  /** Scalar text, where `#` is not a comment and a blank line is not a separator. */
  readonly opaque: readonly YamlSpan[];
}

const startsWith = (path: Path, prefix: Path): boolean => prefix.every((key, index) => key === path[index]);

const extractLayout = ({ text, entries, opaque }: View): LandofileLayoutEntry[] => {
  const root: Notes = { above: [], below: [] };
  const notes = new Map<string, Notes>([["[]", root]]);
  for (const { path, mergedInto } of entries)
    if (!mergedInto) notes.set(JSON.stringify(path), { above: [], below: [] });
  const at = (path: Path): Notes => notes.get(JSON.stringify(path)) ?? root;
  const column = (entry: Entry): number => entry.start - (text.lastIndexOf("\n", entry.start - 1) + 1);

  // A merge entry has no output path, so its comments go to the next real entry of the same mapping.
  const placeAbove = (index: number, lines: readonly string[]): void => {
    const entry = entries[index];
    if (!entry) return;
    const { mergedInto: container } = entry;
    if (container) {
      const next = entries.findIndex(
        ({ path, mergedInto }, other) =>
          other > index && !mergedInto && path.length === container.length + 1 && startsWith(path, container),
      );
      if (next < 0) at(container).below.push(...lines);
      else placeAbove(next, lines);
      return;
    }
    // The Lando 4 reader rejects a bare `- # note`, so an item's first key passes its comments to the item.
    const parent = entry.path.slice(0, -1);
    const isFirstKey = typeof parent.at(-1) === "number" && entries[index - 1]?.path.length === parent.length;
    at(isFirstKey ? parent : entry.path).above.push(...lines);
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
    if (index > first && pending.length > 0) {
      const documentEnd = first === 0 ? pending.lastIndexOf("") + 1 : 0;
      root.above.push(...pending.slice(0, documentEnd));
      placeAbove(first, pending.slice(documentEnd));
      pending = [];
    }
    if (!line.trim()) {
      const isSeparator = !opaque.some((span) => span.start <= start && start < span.end);
      if (isSeparator && pending.at(-1) !== "" && (first > 0 || pending.length > 0)) pending.push("");
      continue;
    }
    const hash = [...line.matchAll(/(?<=^|[\s,[\]{}])#/gu)].find(
      (match) => !opaque.some((span) => span.start <= start + match.index && start + match.index < span.end),
    )?.index;
    if (hash === undefined) continue;
    const note = line
      .slice(hash)
      .trimEnd()
      .replace(/[^\P{Cc}\t]|[\u2028\u2029]/gu, " ");
    if (note.startsWith("# yaml-language-server:")) continue;
    if (line.slice(0, hash).trim()) {
      const onLine = entries.slice(first, index);
      const owner =
        onLine.find((entry) => entry.end <= end) ??
        onLine.at(-1) ??
        entries.slice(0, first).find((entry) => entry.end > start && entry.end <= end) ??
        entries[first - 1];
      if (!owner) pending.push(note);
      else if (owner.mergedInto) placeAbove(entries.indexOf(owner), [note]);
      else if (at(owner.path).inline !== undefined) at(owner.path).above.push(note);
      else at(owner.path).inline = note;
      continue;
    }
    const previous = entries[index - 1];
    const next = entries[index];
    const indent = line.search(/\S/u);
    const dedents = !next || (previous && column(next) < column(previous) && indent > column(next));
    if (previous && dedents && !pending.some((held) => held !== "")) {
      const container =
        entries
          .slice(0, index)
          .findLast(
            (entry) => !entry.mergedInto && startsWith(previous.path, entry.path) && column(entry) < indent,
          )?.path ?? [];
      if (!next || !startsWith(next.path.slice(0, -1), container)) {
        at(container).below.push(...pending, note);
        pending = [];
        continue;
      }
    }
    pending.push(note);
  }
  root.below.push(...(pending.at(-1) === "" ? pending.slice(0, -1) : pending));
  return [...notes].map(([path, { above, inline, below }]) => ({
    path: JSON.parse(path),
    ...(above.length > 0 ? { above } : {}),
    ...(inline === undefined ? {} : { inline }),
    ...(below.length > 0 ? { below } : {}),
  }));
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
  const add = (node: LegacyNode, { path, start, mergedInto }: Omit<Entry, "end">): number => {
    const index = entries.push({ path, start, end: start, mergedInto }) - 1;
    const end = walk(node, path, mergedInto);
    entries[index] = { path, start, end, mergedInto };
    return end;
  };
  // A flow collection's span stops at its last child, before the closing bracket.
  const closed = (end: number): number => {
    const closer = /(?:[\s,]|#.*\n)*[\]}]/uy;
    closer.lastIndex = end;
    return closer.test(text) ? closer.lastIndex : end;
  };
  const walk = (node: LegacyNode, path: Path, mergedInto: Path | undefined): number => {
    const start = node.span.start.offset;
    let end = node.span.end.offset;
    if (node.kind === "mapping" && node.entries.length > 0) {
      for (const { key, projectedKey, value } of node.entries) {
        opaque.push({ start: key.span.start.offset, end: key.span.end.offset });
        end = add(value, {
          path: [...path, projectedKey ?? "<<"],
          start: key.span.start.offset,
          mergedInto: mergedInto ?? (projectedKey === undefined ? path : undefined),
        });
      }
      return closed(end);
    }
    if (node.kind === "sequence" && node.items.length > 0) {
      const dash = start - (text.lastIndexOf("\n", start - 1) + 1);
      for (const [index, item] of node.items.entries()) {
        let itemStart = item.span.start.offset;
        if (text[start] === "-") {
          // The item's span starts at its value, which can follow the dash by a tag, an anchor or a line.
          let line = text.lastIndexOf("\n", itemStart - 1) + 1;
          while (line > start && text[line + dash] !== "-") line = text.lastIndexOf("\n", line - 2) + 1;
          itemStart = Math.max(start, line + dash);
        }
        end = add(item, { path: [...path, index], start: itemStart, mergedInto });
      }
      return closed(end);
    }
    if (node.kind === "scalar" && (node.style === "literal" || node.style === "folded")) {
      const body = text.indexOf("\n", start) + 1;
      if (body > 0) opaque.push(blockBody(text, text.slice(start, body), { start: body, end }));
    } else opaque.push({ start, end });
    return end;
  };
  if (document.root) walk(document.root, [], undefined);
  return extractLayout({ text, entries, opaque });
};

/** The comments, blank lines and key order of a Lando 4 file. Throws `YamlReadError` when it does not parse. */
export const readLandofileLayout = (text: string): LandofileLayoutEntry[] => {
  const entries: Entry[] = [];
  const opaque: YamlSpan[] = [];
  const walk = (node: YamlNode, path: Path, mergedInto: Path | undefined): void => {
    if (node.kind === "mapping") {
      for (const { key, keySpan, value, merge, explicit } of node.entries) {
        const child = [...path, key];
        const merged = mergedInto ?? (merge ? path : undefined);
        entries.push({
          path: child,
          start: explicit?.start ?? keySpan.start,
          end: value.end,
          mergedInto: merged,
        });
        opaque.push(keySpan);
        walk(value, child, merged);
      }
    } else if (node.kind === "sequence") {
      for (const [index, { marker, value }] of node.items.entries()) {
        entries.push({
          path: [...path, index],
          start: marker?.start ?? value.start,
          end: value.end,
          mergedInto,
        });
        walk(value, [...path, index], mergedInto);
      }
    } else if (node.kind === "tagged") {
      if (node.mode === "wrap" && node.payload) walk(node.payload, path, mergedInto);
    } else if (node.kind === "scalar" && (node.style === "literal" || node.style === "folded")) {
      opaque.push(blockBody(text, text.slice(node.header.start, node.header.end), node.content));
    } else opaque.push({ start: node.start, end: node.end });
  };
  walk(readYamlDocument(text, LANDOFILE_YAML_POLICY).root, [], undefined);
  return extractLayout({ text, entries, opaque });
};
