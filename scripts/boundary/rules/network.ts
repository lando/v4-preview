import ts from "@typescript/typescript6";

import type { BoundaryRule } from "../types.ts";
import { CORE_AND_PLUGIN_SOURCE_ROOTS } from "../workspace-roots.ts";

// Global objects whose `.fetch` is a direct global fetch read.
const GLOBAL_OBJECTS = new Set<string>(["globalThis", "Bun", "self", "window"]);

const unwrap = (expression: ts.Expression): ts.Expression => {
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  )
    return unwrap(expression.expression);
  return expression;
};

const isUnshadowedGlobal = (checker: ts.TypeChecker, identifier: ts.Identifier): boolean => {
  const symbol = checker.getSymbolAtLocation(identifier);
  return symbol === undefined || symbol.declarations === undefined || symbol.declarations.length === 0;
};

const isTypeOnlyContext = (node: ts.Node): boolean =>
  ts.isTypeNode(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isTypeParameterDeclaration(node);

const isNonReferenceName = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  if (ts.isBindingElement(parent)) return parent.name === node || parent.propertyName === node;
  if (ts.isImportSpecifier(parent)) return parent.name === node || parent.propertyName === node;
  if (ts.isExportSpecifier(parent)) return parent.name === node || parent.propertyName === node;
  if (ts.isImportClause(parent)) return parent.name === node;
  if (ts.isNamespaceImport(parent) || ts.isNamespaceExport(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isPropertyAssignment(parent)) return parent.name === node;
  if (
    ts.isPropertySignature(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isEnumMember(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isFunctionExpression(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isClassExpression(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isModuleDeclaration(parent)
  )
    return parent.name === node;
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent))
    return parent.label === node;
  if (ts.isQualifiedName(parent)) return true;
  if (ts.isJsxAttribute(parent)) return parent.name === node;
  return false;
};

const globalFetchMatch = (node: ts.Node, checker: ts.TypeChecker): string | undefined => {
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text !== "fetch") return undefined;
    const target = unwrap(node.expression);
    if (ts.isIdentifier(target) && GLOBAL_OBJECTS.has(target.text) && isUnshadowedGlobal(checker, target))
      return `${target.text}.fetch`;
    return undefined;
  }
  if (ts.isElementAccessExpression(node)) {
    const target = unwrap(node.expression);
    const argument = node.argumentExpression;
    if (
      ts.isIdentifier(target) &&
      GLOBAL_OBJECTS.has(target.text) &&
      isUnshadowedGlobal(checker, target) &&
      ts.isStringLiteralLike(argument) &&
      argument.text === "fetch"
    )
      return `${target.text}['fetch']`;
  }
  return undefined;
};

const destructuredFetchMatches = (
  node: ts.VariableDeclaration,
  checker: ts.TypeChecker,
): ReadonlyArray<{ readonly node: ts.Node; readonly detail: string }> => {
  if (!ts.isObjectBindingPattern(node.name) || node.initializer === undefined) return [];
  const receiver = unwrap(node.initializer);
  if (
    !ts.isIdentifier(receiver) ||
    !GLOBAL_OBJECTS.has(receiver.text) ||
    !isUnshadowedGlobal(checker, receiver)
  )
    return [];
  const matches: { readonly node: ts.Node; readonly detail: string }[] = [];
  for (const element of node.name.elements) {
    const propertyName = element.propertyName;
    if (propertyName === undefined) {
      if (ts.isIdentifier(element.name) && element.name.text === "fetch")
        matches.push({ node: element, detail: `${receiver.text}.fetch` });
    } else if (ts.isIdentifier(propertyName) && propertyName.text === "fetch") {
      matches.push({ node: element, detail: `${receiver.text}.fetch` });
    } else if (ts.isStringLiteral(propertyName) && propertyName.text === "fetch") {
      matches.push({ node: element, detail: `${receiver.text}['fetch']` });
    } else if (
      ts.isComputedPropertyName(propertyName) &&
      ts.isStringLiteralLike(propertyName.expression) &&
      propertyName.expression.text === "fetch"
    ) {
      matches.push({ node: element, detail: `${receiver.text}['fetch']` });
    }
  }
  return matches;
};

const destructuredAssignmentMatches = (
  node: ts.BinaryExpression,
  checker: ts.TypeChecker,
): ReadonlyArray<{ readonly node: ts.Node; readonly detail: string }> => {
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isObjectLiteralExpression(node.left))
    return [];
  const receiver = unwrap(node.right);
  if (
    !ts.isIdentifier(receiver) ||
    !GLOBAL_OBJECTS.has(receiver.text) ||
    !isUnshadowedGlobal(checker, receiver)
  )
    return [];
  const matches: { readonly node: ts.Node; readonly detail: string }[] = [];
  for (const prop of node.left.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "fetch") {
      matches.push({ node: prop, detail: `${receiver.text}.fetch` });
    } else if (ts.isPropertyAssignment(prop)) {
      const name = prop.name;
      if (ts.isIdentifier(name) && name.text === "fetch") {
        matches.push({ node: prop, detail: `${receiver.text}.fetch` });
      } else if (ts.isStringLiteral(name) && name.text === "fetch") {
        matches.push({ node: prop, detail: `${receiver.text}['fetch']` });
      } else if (
        ts.isComputedPropertyName(name) &&
        ts.isStringLiteralLike(name.expression) &&
        name.expression.text === "fetch"
      ) {
        matches.push({ node: prop, detail: `${receiver.text}['fetch']` });
      }
    }
  }
  return matches;
};

export const networkRule = {
  id: "network",
  scope: {
    roots: [...CORE_AND_PLUGIN_SOURCE_ROOTS, "container-runtime/src", "sdk/src"].filter(
      (root) => root !== "http-client/src",
    ),
    extensions: [".ts"],
    excludeTestFiles: true,
  },
  carveOuts: { files: [], prefixes: [] },
  passMessage: "Network boundary check passed.",
  failureHeadline:
    "Network boundary check failed. Lando-owned outbound HTTP must route through @lando/http-client, not direct global fetch or Effect FetchHttpClient. Only http-client/src may own those transports.",
  onProgram: async (context) => {
    const sources = await Promise.all(context.files.map((file) => context.sourceFile(file)));
    const byName = new Map(sources.map((source) => [source.fileName, source]));
    const options: ts.CompilerOptions = { noLib: true, noResolve: true };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = (name) => byName.get(name);
    const checker = ts.createProgram([...byName.keys()], options, host).getTypeChecker();
    for (const [index, source] of sources.entries()) {
      const file = context.files[index];
      if (file === undefined) continue;
      const report = (node: ts.Node, detail: string): void => {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        context.report(file.relativePath, line + 1, detail);
      };
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node)) {
          if (ts.isStringLiteralLike(node.moduleSpecifier)) {
            if (node.moduleSpecifier.text === "effect/http/FetchHttpClient")
              report(node, "effect/http/FetchHttpClient");
            else if (
              node.moduleSpecifier.text === "effect/http" &&
              node.importClause?.namedBindings !== undefined &&
              ts.isNamedImports(node.importClause.namedBindings) &&
              node.importClause.namedBindings.elements.some(
                (entry) => (entry.propertyName ?? entry.name).text === "FetchHttpClient",
              )
            )
              report(node, "effect/http FetchHttpClient");
          }
          return;
        }
        if (ts.isExportDeclaration(node)) return;
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const argument = node.arguments[0];
          if (
            argument !== undefined &&
            ts.isStringLiteralLike(argument) &&
            argument.text === "effect/http/FetchHttpClient"
          )
            report(node, "effect/http/FetchHttpClient");
        }
        if (isTypeOnlyContext(node)) return;

        const globalMatch = globalFetchMatch(node, checker);
        if (globalMatch !== undefined) report(node, globalMatch);
        if (ts.isVariableDeclaration(node)) {
          for (const match of destructuredFetchMatches(node, checker)) report(match.node, match.detail);
        }
        if (ts.isBinaryExpression(node)) {
          for (const match of destructuredAssignmentMatches(node, checker)) report(match.node, match.detail);
        }
        if (ts.isIdentifier(node) && node.text === "fetch") {
          if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
            if (checker.getShorthandAssignmentValueSymbol(node.parent) === undefined) report(node, "fetch");
          } else if (!isNonReferenceName(node) && checker.getSymbolAtLocation(node) === undefined) {
            report(node, "fetch");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  },
} satisfies BoundaryRule;
