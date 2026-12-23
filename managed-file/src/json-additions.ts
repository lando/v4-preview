import { isDeepStrictEqual } from "node:util";
import { ManagedFileError } from "@lando/sdk/errors";
import { Effect, Predicate } from "effect";
import { type Node, parseTree } from "jsonc-parser";
import { decode } from "./codecs.ts";

interface TextAdditions {
  readonly content: string;
  /** The inserted lines in file order, without the text around them. */
  readonly added: readonly string[];
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly added: string;
}

/** An object member, or an array item when `key` is absent. */
interface Member {
  readonly key?: string;
  readonly value: unknown;
}

const EOL = /\r?\n/u;

const indentAt = (text: string, offset: number): string =>
  /^[\t ]*/u.exec(text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset))?.[0] ?? "";

/** The line breaks, indentation unit and one-line spacing `text` already uses. */
const jsonStyle = (text: string, root: Node) => {
  const [first] = root.children ?? [];
  const multiline = first === undefined || EOL.test(text.slice(root.offset, first.offset));
  return {
    multiline,
    eol: EOL.exec(text)?.[0] ?? "\n",
    unit: first !== undefined && multiline ? indentAt(text, first.offset) : "  ",
    space: first?.colonOffset === undefined || /\s/u.test(text.charAt(first.colonOffset + 1)) ? " " : "",
  };
};
type JsonStyle = ReturnType<typeof jsonStyle>;

const oneLine = (value: unknown, { space }: JsonStyle): string =>
  space === ""
    ? JSON.stringify(value)
    : // Strings escape their line breaks, so every one here is layout.
      JSON.stringify(value, null, 1)
        .replace(/\[\n */gu, "[")
        .replace(/\n *\]/gu, "]")
        .replace(/\n */gu, " ");

const insertMembers = (text: string, node: Node, members: readonly Member[], style: JsonStyle): Edit => {
  const [first] = node.children ?? [];
  const last = node.children?.at(-1);
  const multiline = first === undefined ? style.multiline : EOL.test(text.slice(node.offset, first.offset));
  const outer = indentAt(text, node.offset);
  const indent = last === undefined ? outer + style.unit : indentAt(text, last.offset);
  const lines = members.map(({ key, value }) => {
    const prefix = key === undefined ? "" : `${JSON.stringify(key)}:${multiline ? " " : style.space}`;
    const body = multiline
      ? JSON.stringify(value, null, style.unit).replaceAll("\n", style.eol + indent)
      : oneLine(value, style);
    return prefix + body;
  });
  const lead = multiline ? style.eol + indent : style.space;
  const added = (multiline ? indent : "") + lines.join(`,${lead}`);
  if (last !== undefined) {
    const end = last.offset + last.length;
    return { start: end, end, text: `,${multiline ? style.eol : style.space}${added}`, added };
  }
  const pad = node.type === "object" ? style.space : "";
  return {
    start: node.offset + 1,
    end: node.offset + node.length - 1,
    text: multiline ? `${style.eol}${added}${style.eol}${outer}` : `${pad}${added}${pad}`,
    added,
  };
};

function* memberEdits(text: string, node: Node, next: unknown, style: JsonStyle): Generator<Edit> {
  let members: readonly Member[] = [];
  if (node.type === "array" && Array.isArray(next)) {
    members = next.slice(node.children?.length ?? 0).map((value) => ({ value }));
  } else if (node.type === "object" && Predicate.isObject(next)) {
    const present = new Set<string>();
    for (const property of node.children ?? []) {
      const [key, value] = property.children ?? [];
      if (typeof key?.value !== "string" || value === undefined) continue;
      present.add(key.value);
      yield* memberEdits(text, value, next[key.value], style);
    }
    members = Object.entries(next).flatMap(([key, value]) => (present.has(key) ? [] : [{ key, value }]));
  }
  if (members.length > 0) yield insertMembers(text, node, members, style);
}

/**
 * Insert what `next` adds to the JSON in `text`, in the file's own style, and leave every other byte alone.
 * `next` must extend the current value: a change to an existing value fails instead of being written.
 */
export const addToJson = Effect.fn("ManagedFile.addToJson")(function* (text: string, next: unknown) {
  yield* decode("json", text, { losslessJson: true, operation: "apply" });
  const root = parseTree(text);
  let content = text;
  const added: string[] = [];
  if (root !== undefined) {
    // Edits inside a member come before the edit that follows it, so offsets only ever grow.
    const edits = [...memberEdits(text, root, next, jsonStyle(text, root))];
    for (const edit of edits.toReversed())
      content = content.slice(0, edit.start) + edit.text + content.slice(edit.end);
    added.push(...edits.flatMap((edit) => edit.added.split(EOL)));
  }
  const written = yield* decode("json", content, { losslessJson: true, operation: "apply" });
  if (!isDeepStrictEqual(written, next))
    return yield* new ManagedFileError({
      reason: "conflict",
      operation: "apply",
      remediation: "Only add members and items to the existing JSON. Do not change what it already has.",
    });
  return { content, added } satisfies TextAdditions;
});
