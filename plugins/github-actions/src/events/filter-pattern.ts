// GitHub's event filter pattern grammar (branches, tags, paths): `*` matches within
// one path segment, `**` across segments, `?` makes the preceding character optional,
// `+` repeats it, `[...]` is a character set with a-z/A-Z/0-9 ranges, `\` escapes the
// next character, and a leading `!` (handled by the list matcher) negates.
type Atom =
  | {
      readonly kind: "char";
      readonly test: (character: string) => boolean;
      readonly optional: boolean;
      readonly repeat: boolean;
    }
  | { readonly kind: "star" }
  | { readonly kind: "globstar" };
export interface FilterPattern {
  readonly negative: boolean;
  readonly atoms: readonly Atom[];
}
/** Thrown when matching exceeds its work budget; the filter cannot be decided locally. */
export class FilterLimit extends Error {}
export interface FilterBudget {
  remaining: number;
}

const rangeClass = (character: string): string | undefined =>
  /[a-z]/u.test(character)
    ? "lower"
    : /[A-Z]/u.test(character)
      ? "upper"
      : /[0-9]/u.test(character)
        ? "digit"
        : undefined;
const literal = (expected: string): Atom => ({
  kind: "char",
  test: (character) => character === expected,
  optional: false,
  repeat: false,
});

const characterSet = (body: string): Atom | undefined => {
  const tests: ((character: string) => boolean)[] = [];
  for (let index = 0; index < body.length; index++) {
    const start = body[index];
    if (start === undefined) return undefined;
    const end = body[index + 2];
    if (body[index + 1] === "-" && end !== undefined) {
      const kind = rangeClass(start);
      if (kind === undefined || kind !== rangeClass(end) || start > end) return undefined;
      tests.push((character) => character >= start && character <= end);
      index += 2;
    } else tests.push((character) => character === start);
  }
  return tests.length === 0
    ? undefined
    : {
        kind: "char",
        test: (character) => tests.some((test) => test(character)),
        optional: false,
        repeat: false,
      };
};

/** Compile one authored filter entry, or `undefined` when it uses syntax outside the grammar. */
export const compileFilterPattern = (text: string): FilterPattern | undefined => {
  const negative = text.startsWith("!");
  const body = negative ? text.slice(1) : text;
  if (body.length === 0 || body.length > 512 || /[\p{Cc}\p{Cf}]/u.test(body)) return undefined;
  const atoms: Atom[] = [];
  for (let index = 0; index < body.length; index++) {
    const character = body[index];
    switch (character) {
      case "\\": {
        const escaped = body[++index];
        if (escaped === undefined) return undefined;
        atoms.push(literal(escaped));
        break;
      }
      case "*":
        if (body[index + 1] === "*") {
          if (body[index + 2] === "*") return undefined;
          atoms.push({ kind: "globstar" });
          index++;
        } else atoms.push({ kind: "star" });
        break;
      case "[": {
        const close = body.indexOf("]", index + 1);
        const set = close < 0 ? undefined : characterSet(body.slice(index + 1, close));
        if (set === undefined) return undefined;
        atoms.push(set);
        index = close;
        break;
      }
      case "?":
      case "+": {
        const previous = atoms.at(-1);
        if (previous?.kind !== "char" || previous.optional || previous.repeat) return undefined;
        atoms[atoms.length - 1] = { ...previous, optional: character === "?", repeat: character === "+" };
        break;
      }
      case undefined:
        return undefined;
      default:
        atoms.push(literal(character));
    }
  }
  return { negative, atoms };
};

const matches = (pattern: FilterPattern, value: string, budget: FilterBudget): boolean => {
  const { atoms } = pattern;
  const memo = new Map<number, boolean>();
  const visit = (atomIndex: number, position: number): boolean => {
    const key = atomIndex * (value.length + 1) + position;
    const prior = memo.get(key);
    if (prior !== undefined) return prior;
    if (--budget.remaining < 0) throw new FilterLimit();
    const atom = atoms[atomIndex];
    const next = value[position];
    let result: boolean;
    if (atom === undefined) result = position === value.length;
    else
      switch (atom.kind) {
        case "star":
          result =
            visit(atomIndex + 1, position) ||
            (next !== undefined && next !== "/" && visit(atomIndex, position + 1));
          break;
        case "globstar": {
          const following = atoms[atomIndex + 1];
          result =
            visit(atomIndex + 1, position) ||
            (following?.kind === "char" && following.test("/") && visit(atomIndex + 2, position)) ||
            (next !== undefined && visit(atomIndex, position + 1));
          break;
        }
        case "char": {
          const consumed = next !== undefined && atom.test(next);
          result =
            (atom.optional && visit(atomIndex + 1, position)) ||
            (consumed &&
              (visit(atomIndex + 1, position + 1) || (atom.repeat && visit(atomIndex, position + 1))));
          break;
        }
        default: {
          const exhaustive: never = atom;
          return exhaustive;
        }
      }
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
};

/** GitHub's ordered evaluation: the last matching entry decides, and a negative entry excludes. */
export const orderedFilterMatch = (
  patterns: readonly FilterPattern[],
  value: string,
  budget: FilterBudget,
): boolean => {
  let included = false;
  for (const pattern of patterns) if (matches(pattern, value, budget)) included = !pattern.negative;
  return included;
};
