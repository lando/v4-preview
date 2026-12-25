/**
 * Statically known strings in a TypeScript source file: literal, template,
 * concatenated, joined, and same-file `const`-bound specifiers, resolved
 * through the lexical scope that binds each identifier.
 */
import ts from "@typescript/typescript6";

/**
 * Resolve an identifier USE to the `const` initializer that lexically binds
 * it, or `undefined` when no statically known `const` binding is in scope.
 */
export type ConstBindingResolver = (identifier: ts.Identifier) => ts.Expression | undefined;

/**
 * Statically evaluate a specifier expression: string literals, template
 * literals, `+` concatenation, parenthesized expressions, and identifiers
 * bound by a same-file `const` whose initializer is itself statically
 * evaluable (the constructed-specifier pattern, e.g.
 * `const mod = "@scope/" + "pkg"; await import(mod)`).
 */
export const resolveStaticString = (
  expression: ts.Expression,
  resolveBinding: ConstBindingResolver,
  seen: ReadonlySet<ts.Expression> = new Set(),
): string | undefined => {
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }
  if (ts.isParenthesizedExpression(expression)) {
    return resolveStaticString(expression.expression, resolveBinding, seen);
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticString(expression.left, resolveBinding, seen);
    if (left === undefined) return undefined;
    const right = resolveStaticString(expression.right, resolveBinding, seen);
    return right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(expression)) {
    let result = expression.head.text;
    for (const span of expression.templateSpans) {
      const value = resolveStaticString(span.expression, resolveBinding, seen);
      if (value === undefined) return undefined;
      result += value + span.literal.text;
    }
    return result;
  }
  if (ts.isIdentifier(expression)) {
    const initializer = resolveBinding(expression);
    if (initializer === undefined || seen.has(initializer)) return undefined;
    return resolveStaticString(initializer, resolveBinding, new Set([...seen, initializer]));
  }
  // `["s", "pec"].join("")` is a statically known string; resolving it keeps
  // literal-based boundary rules from being evaded by array composition.
  if (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.name.text === "join" &&
    ts.isArrayLiteralExpression(expression.expression.expression)
  ) {
    const [separatorArgument] = expression.arguments;
    const separator =
      separatorArgument === undefined ? "," : resolveStaticString(separatorArgument, resolveBinding, seen);
    if (separator === undefined) return undefined;
    const parts = expression.expression.expression.elements.map((element) =>
      resolveStaticString(element, resolveBinding, seen),
    );
    return parts.some((part) => part === undefined) ? undefined : parts.join(separator);
  }
  return undefined;
};

/**
 * Nodes that open a lexical scope for `const` declarations. Function bodies
 * are `Block`s, so this list covers module scope, block statements, `case`
 * blocks, namespace bodies, and `for` heads (`for (const x of ...)`).
 */
const isConstScopeBoundary = (node: ts.Node): boolean =>
  ts.isSourceFile(node) ||
  ts.isBlock(node) ||
  ts.isModuleBlock(node) ||
  ts.isCaseBlock(node) ||
  ts.isForStatement(node) ||
  ts.isForOfStatement(node) ||
  ts.isForInStatement(node);

const enclosingConstScope = (node: ts.Node): ts.Node => {
  let current: ts.Node = node;
  while (!isConstScopeBoundary(current)) current = current.parent;
  return current;
};

/**
 * Index every same-file `const` binding BY ITS LEXICAL SCOPE, and return a
 * resolver that walks an identifier use outward through its enclosing scopes
 * to the nearest binding. A flat name-keyed map would let a later block- or
 * function-scoped `const` overwrite the module-scope binding that actually
 * resolves a dynamic `import()` / `require()` argument, making the gate
 * evaluate the wrong module string and miss a boundary violation.
 */
export const collectConstBindings = (source: ts.SourceFile): ConstBindingResolver => {
  const scopes = new Map<ts.Node, Map<string, ts.Expression>>();

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0) {
      const scope = enclosingConstScope(node);
      const bindings = scopes.get(scope) ?? new Map<string, ts.Expression>();
      scopes.set(scope, bindings);
      for (const declaration of node.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
          bindings.set(declaration.name.text, declaration.initializer);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);

  return (identifier) => {
    for (let node: ts.Node | undefined = identifier.parent; node !== undefined; node = node.parent) {
      const binding = scopes.get(node)?.get(identifier.text);
      if (binding !== undefined) return binding;
    }
    return undefined;
  };
};
