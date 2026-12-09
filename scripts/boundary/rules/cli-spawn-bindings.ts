/** Lexical lookups for the CLI spawn tracer: what an identifier can hold, and who calls a function. */
import ts from "@typescript/typescript6";

export type FunctionLike =
  | ts.FunctionDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.MethodDeclaration;

export type Binding =
  | { readonly kind: "values"; readonly values: readonly ts.Expression[] }
  | { readonly kind: "parameter"; readonly fn: FunctionLike; readonly index: number }
  | { readonly kind: "function"; readonly fn: FunctionLike }
  | { readonly kind: "import"; readonly specifier: string; readonly name: string };

export const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAwaitExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node)
    ? unwrap(node.expression)
    : node;

export const calleeName = (call: ts.CallExpression | ts.NewExpression): string | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
};

export const isFunctionLike = (node: ts.Node): node is FunctionLike =>
  ts.isFunctionDeclaration(node) ||
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node);

export const assignmentsTo = (name: string, scope: ts.Node): readonly ts.Expression[] => {
  const values: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === name
    ) {
      values.push(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return values;
};

export const statementBinding = (
  statement: ts.Statement,
  name: string,
  scope: ts.Node,
): Binding | undefined => {
  if (ts.isVariableStatement(statement)) {
    const declaration = statement.declarationList.declarations.find(
      (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name,
    );
    if (declaration === undefined) return undefined;
    const initializer = declaration.initializer && unwrap(declaration.initializer);
    if (initializer !== undefined && isFunctionLike(initializer))
      return { kind: "function", fn: initializer };
    return { kind: "values", values: [...(initializer ? [initializer] : []), ...assignmentsTo(name, scope)] };
  }
  if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
    return { kind: "function", fn: statement };
  }
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return undefined;
  const bindings = statement.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return undefined;
  const element = bindings.elements.find((candidate) => candidate.name.text === name);
  if (element === undefined) return undefined;
  return {
    kind: "import",
    specifier: statement.moduleSpecifier.text,
    name: element.propertyName?.text ?? name,
  };
};

/** The innermost declaration that binds `identifier`, walking lexical scopes outward. */
export const bindingOf = (identifier: ts.Identifier): Binding | undefined => {
  for (let node: ts.Node | undefined = identifier.parent; node !== undefined; node = node.parent) {
    if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) {
      for (const statement of node.statements) {
        const binding = statementBinding(statement, identifier.text, node);
        if (binding !== undefined) return binding;
      }
    }
    if (isFunctionLike(node)) {
      const index = node.parameters.findIndex(
        (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === identifier.text,
      );
      if (index !== -1) return { kind: "parameter", fn: node, index };
    }
  }
  return undefined;
};

export const functionName = (fn: FunctionLike): string | undefined => {
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text;
  const parent = fn.parent;
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
};

export const isExported = (fn: FunctionLike): boolean => {
  const statement = ts.isFunctionDeclaration(fn) ? fn : fn.parent?.parent?.parent;
  return (
    statement !== undefined &&
    ts.canHaveModifiers(statement) &&
    (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  );
};

export const returnedValues = (fn: FunctionLike): readonly ts.Expression[] => {
  const body = fn.body;
  if (body === undefined) return [];
  if (!ts.isBlock(body)) return [body];
  const values: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node) && node.expression !== undefined) values.push(node.expression);
    if (!isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
  return values;
};

export const callsTo = (name: string, scope: ts.Node): readonly ts.CallExpression[] => {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return calls;
};
