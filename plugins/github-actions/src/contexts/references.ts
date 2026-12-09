import { ContextAccess, type Expr, IndexAccess, Literal, Star } from "@actions/expressions/ast";
import * as data from "@actions/expressions/data/index";
import { UnavailableContext } from "../language/errors.ts";
import { expressionChildren } from "../language/expressions.ts";

// A context path an expression reads, from its AST. A dynamic index ends the path.
type Segment =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "any" }
  | { readonly kind: "dynamic" };
interface Path {
  readonly root: string;
  readonly segments: readonly Segment[];
}

const segment = (index: Expr): Segment => {
  if (index instanceof Star) return { kind: "any" };
  if (index instanceof Literal) {
    const value = index.literal;
    if (value instanceof data.StringData) return { kind: "key", key: value.value };
    if (value instanceof data.NumberData && Number.isSafeInteger(value.value) && value.value >= 0)
      return { kind: "index", index: value.value };
  }
  return { kind: "dynamic" };
};
const collect = (node: Expr, paths: Path[]): void => {
  if (!(node instanceof IndexAccess || node instanceof ContextAccess)) {
    for (const child of expressionChildren(node)) collect(child, paths);
    return;
  }
  const indices: Expr[] = [];
  let base: Expr = node;
  while (base instanceof IndexAccess) {
    indices.unshift(base.index);
    base = base.expr;
  }
  const segments: Segment[] = [];
  for (const index of indices) {
    const next = segment(index);
    if (next.kind === "dynamic") collect(index, paths);
    if (segments.at(-1)?.kind !== "dynamic") segments.push(next);
  }
  if (base instanceof ContextAccess) paths.push({ root: base.name.lexeme, segments });
  else collect(base, paths);
};

// A value is unknown when it, or anything inside it, is still partial.
const settle = (value: data.ExpressionData): void => {
  if (value instanceof data.Dictionary) for (const pair of value.pairs()) settle(pair.value);
  else if (value instanceof data.Array) for (const item of value.values()) settle(item);
};
const step = (value: data.ExpressionData, next: Segment): readonly data.ExpressionData[] => {
  switch (next.kind) {
    case "key":
      return [value instanceof data.Dictionary ? (value.get(next.key) ?? new data.Null()) : new data.Null()];
    case "index":
      return [
        value instanceof data.Array ? (value.values()[next.index] ?? new data.Null()) : new data.Null(),
      ];
    case "any":
      return value instanceof data.Dictionary || value instanceof data.Array ? value.values() : [];
    case "dynamic":
      settle(value);
      return [];
    default: {
      const exhaustive: never = next;
      return exhaustive;
    }
  }
};
const resolved = (path: Path, context: data.Dictionary): boolean => {
  try {
    const root = context.get(path.root);
    if (root === undefined) return true;
    let values: readonly data.ExpressionData[] = [root];
    for (const next of path.segments) values = values.flatMap((value) => step(value, next));
    for (const value of values) settle(value);
    return true;
  } catch (error) {
    if (error instanceof UnavailableContext) return false;
    throw error;
  }
};
const identifier = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const render = (path: Path): string =>
  path.segments.reduce((text, next) => {
    switch (next.kind) {
      case "key":
        return identifier.test(next.key)
          ? `${text}.${next.key}`
          : `${text}['${next.key.replaceAll("'", "''")}']`;
      case "index":
        return `${text}[${next.index}]`;
      case "any":
        return `${text}.*`;
      case "dynamic":
        return `${text}[?]`;
      default: {
        const exhaustive: never = next;
        return exhaustive;
      }
    }
  }, path.root);

/**
 * The context paths the expressions may read whose values the facts do not settle, in
 * reading order. "May": evaluation can short-circuit before reaching some of them.
 * Actions context keys are case-insensitive, so paths differing only in case are one.
 */
export const unresolvedReferences = (asts: readonly Expr[], context: data.Dictionary): readonly string[] => {
  const paths: Path[] = [];
  for (const ast of asts) collect(ast, paths);
  const seen = new Set<string>();
  const references: string[] = [];
  for (const path of paths) {
    const text = render(path);
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    if (!resolved(path, context)) references.push(text);
  }
  return references;
};
