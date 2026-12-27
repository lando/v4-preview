import { Schema } from "effect";
import type { ExpressionNode, ExpressionTemplate, ShellParamSegment } from "./ast.ts";
import { visitReads } from "./reads.ts";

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

// Only branches and value-selecting helpers need their children's kinds.
// Their result is known exactly when every possible result has the same kind.
const resultKind = (root: ExpressionNode): ExpressionValueKind => {
  const pending = [root];
  let result: ExpressionValueKind | undefined;
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    let kind: ExpressionValueKind;
    switch (node.kind) {
      case "Literal": {
        const type = typeof node.value;
        kind = type === "string" || type === "number" || type === "boolean" ? type : "unknown";
        break;
      }
      case "ArrayLiteral":
        kind = "array";
        break;
      case "ObjectLiteral":
        kind = "object";
        break;
      case "Path":
      case "Access":
        return "unknown";
      case "Conditional":
        pending.push(node.consequent, node.alternate);
        continue;
      case "Call":
        if (node.callee === "default" || node.callee === "and" || node.callee === "or") {
          const [left, right] = node.args;
          if (!left || !right) return "unknown";
          pending.push(left, right);
          continue;
        }
        kind = node.callee.startsWith("path.") ? "string" : (helperKinds.get(node.callee) ?? "unknown");
        break;
    }
    if (result !== undefined && result !== kind) return "unknown";
    result = kind;
  }
  return result ?? "unknown";
};

export const analyzeExpression = (ast: ExpressionTemplate | ExpressionNode): ExpressionAnalysis => {
  const scopes = new Set<string>();
  const callees = new Set<string>();
  let dispatchKnown = true;
  visitReads(ast, {
    path: (head) => scopes.add(head),
    call: (node) => callees.add(node.callee),
    afterCall(node) {
      if (node.callee !== "map" && node.callee !== "filter") return;
      const target = node.args[1];
      if (target?.kind === "Literal" && typeof target.value === "string") callees.add(target.value);
      else dispatchKnown = false;
    },
  });
  const shellParameters: ShellParamSegment[] = [];
  const secretReferences: string[] = [];
  let last: ExpressionNode | undefined;
  if ("whole" in ast) {
    for (const segment of ast.segments) {
      if (segment.kind === "InterpolationSegment") last = segment.expression;
      if (segment.kind === "ShellParamSegment") shellParameters.push(segment);
      if (segment.kind === "SecretRefSegment") secretReferences.push(segment.name);
    }
  } else last = ast;
  return {
    scopes,
    callees,
    dispatchKnown,
    shellParameters,
    secretReferences,
    kind: last ? resultKind(last) : "unknown",
  };
};
