import { Effect } from "effect";

/** The outcome of merging an edited buffer with changes another writer made to the same file. */
export type ConfigTextMerge =
  | { readonly kind: "clean"; readonly text: string }
  | { readonly kind: "conflict" };

/** `base[start, end)` replaced by `lines`, made by one side. */
interface Hunk {
  readonly side: "ours" | "theirs";
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

// Each line keeps its own terminator, so joining the lines restores the exact bytes.
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];

const hunksOf = (
  diffArrays: typeof import("diff").diffArrays,
  side: Hunk["side"],
  base: string[],
  next: string[],
): Hunk[] => {
  const hunks: Hunk[] = [];
  let position = 0;
  let open: { start: number; end: number; lines: string[] } | undefined;
  for (const change of diffArrays(base, next)) {
    if (!change.added && !change.removed) {
      if (open !== undefined) hunks.push({ side, ...open });
      open = undefined;
      position += change.count;
      continue;
    }
    open ??= { start: position, end: position, lines: [] };
    if (change.removed) {
      position += change.count;
      open.end = position;
    } else {
      open.lines.push(...change.value);
    }
  }
  if (open !== undefined) hunks.push({ side, ...open });
  return hunks;
};

/** Apply one side's hunks, which all lie inside `base[start, end)`, to that range. */
const applyWithin = (base: string[], start: number, end: number, hunks: readonly Hunk[]): string => {
  let text = "";
  let position = start;
  for (const hunk of hunks) {
    text += base.slice(position, hunk.start).join("") + hunk.lines.join("");
    position = hunk.end;
  }
  return text + base.slice(position, end).join("");
};

/**
 * Line-based three-way merge with diff3 semantics: each side's changes are hunks against `base`,
 * and hunks from different sides that overlap or touch (including insertions at the same line)
 * conflict unless both sides produce the same text there.
 */
export const mergeConfigText = Effect.fnUntraced(function* (input: {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}): Effect.fn.Return<ConfigTextMerge> {
  if (input.ours === input.theirs || input.theirs === input.base) return { kind: "clean", text: input.ours };
  if (input.ours === input.base) return { kind: "clean", text: input.theirs };
  const { diffArrays } = yield* Effect.promise(() => import("diff"));
  const base = splitLines(input.base);
  const hunks = [
    ...hunksOf(diffArrays, "ours", base, splitLines(input.ours)),
    ...hunksOf(diffArrays, "theirs", base, splitLines(input.theirs)),
  ].sort((left, right) => left.start - right.start || left.end - right.end);

  let text = "";
  let position = 0;
  let index = 0;
  while (index < hunks.length) {
    const first = hunks[index] as Hunk;
    const group = [first];
    let end = first.end;
    index += 1;
    while (index < hunks.length && (hunks[index] as Hunk).start <= end) {
      const next = hunks[index] as Hunk;
      group.push(next);
      end = Math.max(end, next.end);
      index += 1;
    }
    const { start } = first;
    const ours = group.filter((hunk) => hunk.side === "ours");
    const theirs = group.filter((hunk) => hunk.side === "theirs");
    const oursText = applyWithin(base, start, end, ours);
    if (ours.length > 0 && theirs.length > 0 && oursText !== applyWithin(base, start, end, theirs))
      return { kind: "conflict" };
    text += base.slice(position, start).join("");
    text += ours.length > 0 ? oursText : applyWithin(base, start, end, theirs);
    position = end;
  }
  return { kind: "clean", text: text + base.slice(position).join("") };
});
