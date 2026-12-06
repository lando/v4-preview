import type { ExpressionNode, ExpressionTemplate, PathSegment } from "../expressions/ast.ts";
import type { AuthoringExpressionExpectedType } from "./landofile-authoring-expression.ts";

// ==== Static helper return kinds deliberately leave runtime-dependent values unknown.
const helperTypes: ReadonlyMap<string, AuthoringExpressionExpectedType> = new Map([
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
  left: AuthoringExpressionExpectedType | undefined,
  right: AuthoringExpressionExpectedType | undefined,
): AuthoringExpressionExpectedType => (left === right ? (left ?? "unknown") : "unknown");

export interface AuthoringTemplateAnalysis {
  /** Sorted unique context scope heads the template reads. */
  readonly scopes: readonly string[];
  readonly callees: ReadonlySet<string>;
  /** Static value kind of the last interpolation, or unknown when it depends on runtime values. */
  readonly inferredType: AuthoringExpressionExpectedType;
}

// ==== Analysis reads scopes, callees, and the static result kind without evaluating anything.
export const analyzeAuthoringTemplate = (template: ExpressionTemplate): AuthoringTemplateAnalysis => {
  const scopes = new Set<string>();
  const callees = new Set<string>();
  const visitSegments = (segments: ReadonlyArray<PathSegment>): void => {
    for (const segment of segments) {
      switch (segment.type) {
        case "dynamic":
          visit(segment.expr);
          break;
        case "prop":
        case "index":
        case "key":
          break;
        default:
          segment satisfies never;
      }
    }
  };
  const visit = (node: ExpressionNode): AuthoringExpressionExpectedType => {
    switch (node.kind) {
      case "Literal": {
        if (node.value === null) return "unknown";
        const kind = typeof node.value;
        return kind === "string" || kind === "number" || kind === "boolean" ? kind : "object";
      }
      case "ArrayLiteral":
        for (const element of node.elements) visit(element);
        return "array";
      case "ObjectLiteral":
        for (const entry of node.entries) visit(entry.value);
        return "object";
      case "Path":
        scopes.add(node.head);
        visitSegments(node.segments);
        return "unknown";
      case "Access":
        visit(node.target);
        visitSegments(node.segments);
        return "unknown";
      case "Call": {
        callees.add(node.callee);
        const args = node.args.map(visit);
        if (node.callee === "default" || node.callee === "and" || node.callee === "or")
          return agree(args[0], args[1]);
        return node.callee.startsWith("path.") ? "string" : (helperTypes.get(node.callee) ?? "unknown");
      }
      case "Conditional":
        visit(node.test);
        return agree(visit(node.consequent), visit(node.alternate));
      default:
        return node satisfies never;
    }
  };
  let inferredType: AuthoringExpressionExpectedType = "unknown";
  for (const segment of template.segments) {
    switch (segment.kind) {
      case "InterpolationSegment":
        inferredType = visit(segment.expression);
        break;
      case "ShellParamSegment":
        scopes.add("env");
        break;
      case "SecretRefSegment":
        scopes.add("secrets");
        break;
      case "LiteralSegment":
      case "CommentSegment":
        break;
      default:
        segment satisfies never;
    }
  }
  return { scopes: [...scopes].sort(), callees, inferredType };
};
