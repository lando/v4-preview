import { type Expr, Grouping, Logical, Unary } from "@actions/expressions/ast";
import type * as data from "@actions/expressions/data/index";
import { TokenType } from "@actions/expressions/lexer";
import { truthy } from "@actions/expressions/result";
import type { ContextRoot } from "./errors.ts";
import { UnavailableContext, expressionFunctionNames } from "./expressions.ts";

/** Truthiness under partial knowledge: `undefined` when the facts cannot decide it. */
export interface Truth {
  readonly value: boolean | undefined;
  /** The context roots whose missing facts left some operand unknown. */
  readonly stopped: readonly ContextRoot[];
}

// `fromJSON` can fail at run time, and GitHub evaluates `&&`/`||` left to right, so an
// unknown operand that may fail hides every operand after it.
const mayFail = (node: Expr): boolean => expressionFunctionNames(node).includes("fromjson");

/**
 * Kleene logic over the truthiness of `&&`, `||`, and `!`: a known false operand decides
 * `&&` and a known true one decides `||` even when another operand is unknown. Only
 * truthiness is decided this way; every other node evaluates exactly.
 */
export const evaluateTruth = (ast: Expr, evaluate: (node: Expr) => data.ExpressionData): Truth => {
  const stopped = new Set<ContextRoot>();
  const visit = (node: Expr): boolean | undefined => {
    if (node instanceof Grouping) return visit(node.group);
    if (node instanceof Unary && node.operator.type === TokenType.BANG) {
      const inner = visit(node.expr);
      return inner === undefined ? undefined : !inner;
    }
    if (node instanceof Logical) {
      const decisive = node.operator.type === TokenType.OR;
      let unknown = false;
      for (const operand of node.args) {
        const value = visit(operand);
        if (value === decisive) return decisive;
        if (value === undefined) {
          if (mayFail(operand)) return undefined;
          unknown = true;
        }
      }
      return unknown ? undefined : !decisive;
    }
    try {
      return truthy(evaluate(node));
    } catch (error) {
      if (!(error instanceof UnavailableContext)) throw error;
      if (error.root !== undefined) stopped.add(error.root);
      return undefined;
    }
  };
  const value = visit(ast);
  return { value, stopped: [...stopped] };
};
