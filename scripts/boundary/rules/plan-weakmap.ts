import ts from "@typescript/typescript6";

import type { BoundaryRule } from "../types.ts";
import { ALL_PACKAGE_SOURCE_ROOTS } from "../workspace-roots.ts";

// Only a whole-plan key type matches; keying by a sub-object that survives
// spread (for example `AppPlanBase["metadata"]`) is deliberately allowed.
const PLAN_KEY_TYPES = new Set([
  "AppPlan",
  "AppPlanBase",
  "AppliedAppPlan",
  "AnyAppPlan",
  "CurrentExecutableAppPlan",
]);
const WEAK_COLLECTIONS = new Set(["WeakMap", "WeakSet"]);

interface Site {
  readonly line: number;
  readonly text: string;
}

const sites = (source: ts.SourceFile): readonly Site[] => {
  const found: Site[] = [];
  const visit = (node: ts.Node): void => {
    const collection =
      ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
        ? node.typeName.text
        : ts.isNewExpression(node) && ts.isIdentifier(node.expression)
          ? node.expression.text
          : undefined;
    if (collection !== undefined && WEAK_COLLECTIONS.has(collection)) {
      const key = (node as ts.TypeReferenceNode | ts.NewExpression).typeArguments?.[0];
      const keyName = (type: ts.TypeNode | undefined): string | undefined => {
        if (type === undefined || !ts.isTypeReferenceNode(type)) return undefined;
        const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text;
        return name === "Readonly" ? keyName(type.typeArguments?.[0]) : name;
      };
      if (PLAN_KEY_TYPES.has(keyName(key) ?? "")) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        if (!found.some((site) => site.line === line)) found.push({ line, text: node.getText(source) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

export const planWeakmapRule = {
  id: "plan-weakmap",
  scope: {
    roots: ALL_PACKAGE_SOURCE_ROOTS,
    extensions: [".ts", ".tsx"],
    excludeDirNames: ["node_modules", "dist"],
  },
  carveOuts: { files: [], prefixes: [] },
  passMessage: "Plan WeakMap check passed.",
  failureHeadline:
    "Plan WeakMap check failed. A WeakMap/WeakSet keyed by a whole plan misses after the plan is spread, rehydrated, or rebuilt. Derive the fact from plan fields, or key by a sub-object that survives spread.",
  onProgram: async (context) => {
    for (const file of context.files) {
      if (!(await context.text(file)).includes("Weak")) continue;
      for (const site of sites(await context.sourceFile(file))) {
        context.report(file.relativePath, site.line, `plan-keyed weak collection: ${site.text}`);
      }
    }
  },
} satisfies BoundaryRule;
