import ts from "@typescript/typescript6";

import type { BoundaryRule } from "../types.ts";

/**
 * Bun's `test.each` title formatting: `%s` substitutes only string rows.
 * A numeric row leaves `%s` literal, so every
 * row shares one name and `-t` cannot select a single row. `%p` formats
 * every value and `%d`/`%f` format numbers; `%i` is not substituted by Bun at all.
 */
const EACH_CALLEES = new Set(["test", "it", "describe"]);
const NUMBER_CONSTANTS = new Set([
  "NaN",
  "POSITIVE_INFINITY",
  "NEGATIVE_INFINITY",
  "MAX_VALUE",
  "MIN_VALUE",
  "MAX_SAFE_INTEGER",
  "MIN_SAFE_INTEGER",
  "EPSILON",
]);

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression)
    : node;

/** True for a row value `%s` would leave unformatted. Strings and templates format fine. */
const isNumericRow = (node: ts.Expression): boolean => {
  const row = unwrap(node);
  if (ts.isStringLiteral(row) || ts.isNoSubstitutionTemplateLiteral(row) || ts.isTemplateExpression(row)) {
    return false;
  }
  // Scoped to numeric rows: boolean/null/undefined rows share the defect
  // but number in the hundreds; widening is tracked separately.
  return (
    ts.isNumericLiteral(row) ||
    ts.isBigIntLiteral(row) ||
    (ts.isPrefixUnaryExpression(row) && isNumericRow(row.operand)) ||
    (ts.isBinaryExpression(row) &&
      row.operatorToken.kind !== ts.SyntaxKind.PlusToken &&
      (isNumericRow(row.left) || isNumericRow(row.right))) ||
    (ts.isBinaryExpression(row) &&
      row.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      isNumericRow(row.left) &&
      isNumericRow(row.right)) ||
    (ts.isPropertyAccessExpression(row) &&
      ts.isIdentifier(row.expression) &&
      row.expression.text === "Number" &&
      NUMBER_CONSTANTS.has(row.name.text))
  );
};

/**
 * True when some `%s` placeholder is filled by a numeric value. Tuple rows
 * pass elements as separate arguments, so the placeholder's position picks
 * the element; scalar rows fill only the first placeholder.
 */
const titleLeavesRowUnformatted = (title: string, rows: readonly ts.Expression[]): boolean => {
  // %% is a literal percent and consumes no argument; %i is never substituted.
  const placeholders = [...title.matchAll(/%[a-zA-Z%]/gu)]
    .map((match) => match[0])
    .filter((placeholder) => placeholder !== "%%");
  return placeholders.some((placeholder, index) => {
    if (placeholder !== "%s" && placeholder !== "%i") return false;
    return rows.some((row) => {
      const unwrapped = unwrap(row);
      if (ts.isArrayLiteralExpression(unwrapped)) {
        const element = unwrapped.elements[index];
        return element !== undefined && isNumericRow(element);
      }
      return index === 0 && isNumericRow(unwrapped);
    });
  });
};

/** Root identifier of a callee chain such as `test.skipIf(cond).each`. */
const rootIdentifier = (node: ts.Expression): string | undefined => {
  let current: ts.Expression = node;
  while (true) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current)) {
      current = current.expression;
      continue;
    }
    return undefined;
  }
};

/** Static text of a title; template substitutions contribute no placeholder. */
const titleText = (node: ts.Expression): string | undefined => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("");
  }
  return undefined;
};

interface TitleSite {
  readonly line: number;
  readonly title: string;
}

const titleSites = (source: ts.SourceFile): readonly TitleSite[] => {
  const sites: TitleSite[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "each" &&
      EACH_CALLEES.has(rootIdentifier(node.expression.expression.expression) ?? "")
    ) {
      const rows = node.expression.arguments[0];
      const title = node.arguments[0];
      if (
        rows !== undefined &&
        title !== undefined &&
        ts.isArrayLiteralExpression(unwrap(rows)) &&
        titleText(title) !== undefined &&
        titleLeavesRowUnformatted(
          titleText(title) ?? "",
          (unwrap(rows) as ts.ArrayLiteralExpression).elements,
        )
      ) {
        sites.push({
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          title: titleText(title) ?? "",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
};

export const testEachTitleRule = {
  id: "test-each-title",
  scope: {
    roots: ["*/test", "plugins/*/test", "scripts"],
    extensions: [".ts", ".tsx"],
    excludeDirNames: ["node_modules", "dist"],
  },
  carveOuts: { files: [], prefixes: [] },
  passMessage: "Test each title check passed.",
  failureHeadline:
    "Test each title check failed. Bun substitutes %s in a test.each title only for string rows; numeric rows keep the literal %s, so rows share one name. Use %p (any value) or %d/%f (numbers); %i is never substituted.",
  onProgram: async (context) => {
    for (const file of context.files) {
      if (!/\.test\.tsx?$/u.test(file.relativePath)) continue;
      if (!(await context.text(file)).includes(".each(")) continue;
      for (const site of titleSites(await context.sourceFile(file))) {
        context.report(file.relativePath, site.line, `test.each title leaves %s unformatted: ${site.title}`);
      }
    }
  },
} satisfies BoundaryRule;
