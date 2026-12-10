import { Schema } from "effect";
import type { ExpressionNode, ExpressionTemplate, PathSegment, ShellParamSegment } from "./ast.ts";

export const ExpressionValueKind = Schema.Literals([
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "unknown",
]).annotate({
  identifier: "ExpressionValueKind",
  description: "Static value kind of an expression, or unknown when it depends on runtime values.",
});
export type ExpressionValueKind = typeof ExpressionValueKind.Type;

/**
 * What a parsed template or expression reads and produces, without evaluating it.
 *
 * `scopes` are context namespaces named by the head of a path lookup inside
 * `{{ ... }}`; `callees` are helper names, including a `map`/`filter` target
 * named by a string literal. `dispatchKnown` is false when such a target is
 * computed, in which case `callees` is incomplete. Shell parameters and secret
 * references are template text, reported separately so each caller decides
 * whether they read the host.
 */
export interface ExpressionAnalysis {
  readonly scopes: ReadonlySet<string>;
  readonly callees: ReadonlySet<string>;
  readonly dispatchKnown: boolean;
  readonly shellParameters: ReadonlyArray<ShellParamSegment>;
  readonly secretReferences: ReadonlyArray<string>;
  /** Static kind of the last interpolation, or of the expression itself. */
  readonly kind: ExpressionValueKind;
}

// Helpers whose result kind never depends on runtime values; the rest stay unknown.
const helperKinds: ReadonlyMap<string, ExpressionValueKind> = new Map([
  ..."boolean eq ne lt gt le ge not contains startsWith endsWith semver.satisfies"
    .split(" ")
    .map((name) => [name, "boolean"] as const),
  ..."lower upper trim join replace url.build shellQuote shellJoin json b64encode b64decode"
    .split(" ")
    .map((name) => [name, "string"] as const),
  ...["split", "keys", "values", "entries", "map", "filter", "range"].map((name) => [name, "array"] as const),
  ...["number", "length", "semver.compare"].map((name) => [name, "number"] as const),
]);

const agree = (
  left: ExpressionValueKind | undefined,
  right: ExpressionValueKind | undefined,
): ExpressionValueKind => (left === right ? (left ?? "unknown") : "unknown");

interface Accumulator {
  readonly scopes: Set<string>;
  readonly callees: Set<string>;
  dispatchKnown: boolean;
}

const visitSegments = (segments: ReadonlyArray<PathSegment>, into: Accumulator): void => {
  for (const segment of segments) if (segment.type === "dynamic") visitNode(segment.expr, into);
};

const visitNode = (node: ExpressionNode, into: Accumulator): ExpressionValueKind => {
  switch (node.kind) {
    case "Literal": {
      if (node.value === null) return "unknown";
      const kind = typeof node.value;
      return kind === "string" || kind === "number" || kind === "boolean" ? kind : "object";
    }
    case "ArrayLiteral":
      for (const element of node.elements) visitNode(element, into);
      return "array";
    case "ObjectLiteral":
      for (const entry of node.entries) visitNode(entry.value, into);
      return "object";
    case "Path":
      into.scopes.add(node.head);
      visitSegments(node.segments, into);
      return "unknown";
    case "Access":
      visitNode(node.target, into);
      visitSegments(node.segments, into);
      return "unknown";
    case "Conditional":
      // Evaluation is lazy, but analysis unions every branch so the reads cannot
      // change with runtime values or hide a helper in the branch not taken.
      visitNode(node.test, into);
      return agree(visitNode(node.consequent, into), visitNode(node.alternate, into));
    case "Call": {
      into.callees.add(node.callee);
      const args = node.args.map((argument) => visitNode(argument, into));
      if (node.callee === "map" || node.callee === "filter") {
        // These dispatch to the helper their second argument names.
        const target = node.args[1];
        if (target?.kind === "Literal" && typeof target.value === "string") into.callees.add(target.value);
        else into.dispatchKnown = false;
      }
      if (node.callee === "default" || node.callee === "and" || node.callee === "or")
        return agree(args[0], args[1]);
      return node.callee.startsWith("path.") ? "string" : (helperKinds.get(node.callee) ?? "unknown");
    }
  }
};

export const isTemplate = (ast: ExpressionTemplate | ExpressionNode): ast is ExpressionTemplate =>
  "whole" in ast;

export const analyzeExpression = (ast: ExpressionTemplate | ExpressionNode): ExpressionAnalysis => {
  const into: Accumulator = { scopes: new Set(), callees: new Set(), dispatchKnown: true };
  if (!isTemplate(ast)) {
    const kind = visitNode(ast, into);
    return { ...into, shellParameters: [], secretReferences: [], kind };
  }
  const shellParameters: ShellParamSegment[] = [];
  const secretReferences: string[] = [];
  let kind: ExpressionValueKind = "unknown";
  for (const segment of ast.segments) {
    switch (segment.kind) {
      case "InterpolationSegment":
        kind = visitNode(segment.expression, into);
        break;
      case "ShellParamSegment":
        shellParameters.push(segment);
        break;
      case "SecretRefSegment":
        secretReferences.push(segment.name);
        break;
      case "LiteralSegment":
      case "CommentSegment":
        break;
      default:
        segment satisfies never;
    }
  }
  return { ...into, shellParameters, secretReferences, kind };
};
