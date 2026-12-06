import { type ExpressionAnalysis, analyzeExpression } from "./analysis.ts";
import type { ExpressionNode, ExpressionTemplate, PathSegment } from "./ast.ts";
import { PURE_EXPRESSION_HELPER_NAMES } from "./evaluator.ts";

const isTemplate = (ast: ExpressionTemplate | ExpressionNode): ast is ExpressionTemplate => "whole" in ast;

const readsOnly = (analysis: ExpressionAnalysis, allowed: ReadonlyArray<string>): boolean => {
  if (!analysis.dispatchKnown) return false;
  const allowedSet = new Set(allowed);
  for (const scope of analysis.scopes) if (!allowedSet.has(scope)) return false;
  for (const callee of analysis.callees) if (!PURE_EXPRESSION_HELPER_NAMES.has(callee)) return false;
  return true;
};

/**
 * True when a parsed template or expression only reads the given context scopes
 * and calls only pure helpers.
 *
 * Literal text and template concatenation are always allowed. A helper that
 * reaches the host - `load`, `import`, `which`, `fs.*` and friends - is never
 * allowed, because those are capabilities rather than context reads. An unknown
 * callee is treated the same way: a caller that defers on this predicate would
 * otherwise keep executable syntax in an accepted document instead of failing.
 */
export const expressionTouchesOnlyScopes = (
  ast: ExpressionTemplate | ExpressionNode,
  allowed: ReadonlyArray<string>,
): boolean => {
  const analysis = analyzeExpression(ast);
  return (
    analysis.shellParameters.length === 0 &&
    analysis.secretReferences.length === 0 &&
    readsOnly(analysis, allowed)
  );
};

/**
 * True when every `{{ ... }}` interpolation in a template reads only the given
 * context scopes through pure helpers, treating `${VAR}` and `${secret:...}`
 * text as inert.
 *
 * This answers a deliberately narrower question than
 * {@link expressionTouchesOnlyScopes}: whether the EXPRESSIONS in a string are
 * safe to resolve, not whether the whole string is free of host-shaped syntax.
 * A caller that replays the shell and secret text verbatim instead of
 * evaluating it - because that text belongs to a shell it will hand the string
 * to - wants this predicate. A caller that is about to evaluate the template as
 * written wants the stricter one, because the evaluator resolves `${VAR}` from
 * the `env` scope and `${secret:...}` from the secret scope.
 */
export const expressionInterpolationsTouchOnlyScopes = (
  ast: ExpressionTemplate | ExpressionNode,
  allowed: ReadonlyArray<string>,
): boolean => readsOnly(analyzeExpression(ast), allowed);

/**
 * The members a parsed template or expression reads under one scope, e.g. the
 * service names behind `services.<name>.creds.*`.
 *
 * A member is the first path segment after the scope head when that segment is
 * static (`services.database`, `services["database"]`). A read of the bare
 * scope or through a computed segment (`services[name]`) cannot be attributed
 * to one member, so `analyzable` turns false and the caller must not treat the
 * set as complete.
 */
export const expressionScopeMembers = (
  ast: ExpressionTemplate | ExpressionNode,
  scope: string,
  access: "member" | "direct-property" = "member",
): { readonly members: ReadonlySet<string>; readonly analyzable: boolean } => {
  const { paths, analyzable } = expressionScopeMemberPaths(ast, scope, access);
  return { members: new Set(paths.map(([name]) => name)), analyzable };
};

const staticSegment = (segment: PathSegment | undefined): string | undefined => {
  if (segment?.type === "prop") return segment.name;
  if (segment?.type === "key") return segment.key;
  if (
    segment?.type === "dynamic" &&
    segment.expr.kind === "Literal" &&
    typeof segment.expr.value === "string"
  )
    return segment.expr.value;
  return undefined;
};

export const expressionScopeRoots = (ast: ExpressionTemplate | ExpressionNode): ReadonlySet<string> =>
  analyzeExpression(ast).scopes;

/** Reads of a scope's first two members; an unknown second member is not a URL-only read. */
export const expressionScopeMemberPaths = (
  ast: ExpressionTemplate | ExpressionNode,
  scope: string,
  access: "member" | "direct-property" = "member",
): { readonly paths: readonly (readonly [string, string | undefined])[]; readonly analyzable: boolean } => {
  const paths: (readonly [string, string | undefined])[] = [];
  let analyzable = true;
  const visitPath = (head: string, segments: ReadonlyArray<PathSegment>): void => {
    if (head !== scope) return;
    const first = segments[0];
    if (access === "direct-property" && (segments.length !== 1 || first?.type !== "prop")) {
      analyzable = false;
      return;
    }
    const member = staticSegment(first);
    if (member !== undefined) paths.push([member, staticSegment(segments[1])]);
    else analyzable = false;
  };
  const visit = (node: ExpressionNode): void => {
    switch (node.kind) {
      case "Literal":
        return;
      case "Path":
        visitPath(node.head, node.segments);
        for (const segment of node.segments) if (segment.type === "dynamic") visit(segment.expr);
        return;
      case "Access":
        if (node.target.kind === "Path" && node.target.head === scope) {
          visitPath(scope, [...node.target.segments, ...node.segments]);
          for (const segment of node.target.segments) if (segment.type === "dynamic") visit(segment.expr);
        } else {
          visit(node.target);
        }
        for (const segment of node.segments) if (segment.type === "dynamic") visit(segment.expr);
        return;
      case "ArrayLiteral":
        for (const element of node.elements) visit(element);
        return;
      case "ObjectLiteral":
        for (const entry of node.entries) visit(entry.value);
        return;
      case "Conditional":
        visit(node.test);
        visit(node.consequent);
        visit(node.alternate);
        return;
      case "Call":
        for (const argument of node.args) visit(argument);
        return;
    }
  };
  if (isTemplate(ast)) {
    for (const segment of ast.segments) {
      if (segment.kind === "InterpolationSegment") visit(segment.expression);
    }
  } else {
    visit(ast);
  }
  return { paths, analyzable };
};
