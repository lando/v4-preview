import ts from "@typescript/typescript6";
import type { BoundaryRule } from "../types.ts";

const isProcess = (node: ts.Expression): boolean =>
  (ts.isIdentifier(node) && node.text === "process") ||
  (ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "globalThis" &&
    node.name.text === "process");

const readsAmbientCwd = (node: ts.Node): boolean => {
  if (ts.isPropertyAccessExpression(node)) return isProcess(node.expression) && node.name.text === "cwd";
  if (ts.isElementAccessExpression(node))
    return (
      isProcess(node.expression) &&
      ts.isStringLiteral(node.argumentExpression) &&
      node.argumentExpression.text === "cwd"
    );
  if (ts.isImportSpecifier(node)) {
    const specifier = node.parent.parent.parent.moduleSpecifier;
    return (
      ts.isStringLiteral(specifier) &&
      (specifier.text === "node:process" || specifier.text === "process") &&
      (node.propertyName ?? node.name).text === "cwd"
    );
  }
  return false;
};

export const invocationCwdRule = {
  id: "invocation-cwd",
  scope: {
    roots: [
      "core/src/cli/commands",
      "core/src/cli/command-specs",
      "core/src/cli/templates",
      "core/src/app",
      "engine/src/operations",
      "engine/src/services",
      "mcp/src",
      "plugins/*/src",
    ],
    extensions: [".ts"],
    excludeTestFiles: true,
  },
  carveOuts: {
    files: [
      // CLI parser ingress, standalone host adapter, and host-native provider preflight capture.
      "core/src/cli/command-specs/apps-init.ts",
      "engine/src/services/host-execution-context.ts",
      "plugins/provider-lando/src/rootless-preflight.ts",
    ],
    prefixes: [],
  },
  passMessage: "Invocation cwd boundary check passed.",
  failureHeadline:
    "Invocation cwd boundary check failed. Command and operation code must use RuntimeCwd or the invocation-scoped host execution context, not process.cwd().",
  onNode: (node, context) => {
    if (!readsAmbientCwd(node)) return;
    const source = node.getSourceFile();
    context.report({
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      detail: node.getText(source),
    });
  },
} satisfies BoundaryRule;
