import type { CallExpressionNode, ExpressionNode, ExpressionTemplate, PathSegment } from "./ast.ts";

interface ReadVisitor {
  readonly path: (head: string, segments: readonly PathSegment[]) => void;
  readonly call?: (node: CallExpressionNode) => void;
  readonly afterCall?: (node: CallExpressionNode) => void;
  readonly requiredOnly?: boolean;
}

// Grouping can split a single path across several access nodes.
export const flattenAccess = (node: ExpressionNode) => {
  if (node.kind !== "Access") return { target: node, segments: node.kind === "Path" ? node.segments : [] };
  let target: ExpressionNode = node;
  const parts: (readonly PathSegment[])[] = [];
  while (target.kind === "Access") {
    parts.push(target.segments);
    target = target.target;
  }
  if (target.kind === "Path") parts.push(target.segments);
  return { target, segments: parts.reverse().flat() };
};

// Pipes and binary operators parse in a loop and can produce trees deeper than
// the JS stack. Inspect every branch in source order, even those evaluated lazily.
export const visitReads = (ast: ExpressionTemplate | ExpressionNode, visitor: ReadVisitor): void => {
  const pending: (ExpressionNode | { kind: "AfterCall"; call: CallExpressionNode })[] = [];
  const pushSegments = (segments: readonly PathSegment[]): void => {
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i];
      if (segment?.type === "dynamic") pending.push(segment.expr);
    }
  };
  if ("whole" in ast) {
    for (const segment of ast.segments)
      if (segment.kind === "InterpolationSegment") pending.push(segment.expression);
    pending.reverse();
  } else pending.push(ast);

  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    switch (node.kind) {
      case "Literal":
        break;
      case "Path":
        visitor.path(node.head, node.segments);
        pushSegments(node.segments);
        break;
      case "Access": {
        const { target, segments } = flattenAccess(node);
        pushSegments(segments);
        if (target.kind === "Path") visitor.path(target.head, segments);
        else pending.push(target);
        break;
      }
      case "ArrayLiteral":
        for (const element of node.elements.toReversed()) pending.push(element);
        break;
      case "ObjectLiteral":
        for (const entry of node.entries.toReversed()) pending.push(entry.value);
        break;
      case "Conditional":
        pending.push(node.alternate, node.consequent, node.test);
        break;
      case "Call":
        visitor.call?.(node);
        if (visitor.afterCall) pending.push({ kind: "AfterCall", call: node });
        for (let i = node.args.length - 1; i >= 0; i--) {
          const argument = node.args[i];
          if (argument === undefined) continue;
          // Only a direct lookup can pass a missing value to default. Its dynamic keys are still required.
          if (visitor.requiredOnly && node.callee === "default" && i === 0 && argument.kind === "Path")
            pushSegments(argument.segments);
          else pending.push(argument);
        }
        break;
      case "AfterCall":
        visitor.afterCall?.(node.call);
        break;
      default:
        node satisfies never;
    }
  }
};
