import { resolve } from "node:path";
import { ScenarioProps } from "@lando/sdk/docs/components";
import type TypeScript from "@typescript/typescript6";
import { Schema } from "effect";
import { casePathFor, pagePathFor } from "./discovery.ts";
import { processor } from "./mdx.ts";
import type { GuideScenarioAst, GuideScenarioNode } from "./model.ts";
import { parseGuideRoot } from "./parser.ts";

export class GuideCaseError extends Schema.TaggedError<GuideCaseError>()("GuideCaseError", {
  sourcePath: Schema.String,
  line: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

export const orphanCaseErrors = (sources: readonly string[]): GuideCaseError[] => {
  const files = new Set(sources);
  return sources
    .filter((path) => path.endsWith(".cases.ts") && !files.has(pagePathFor(path)))
    .map(
      (sourcePath) =>
        new GuideCaseError({
          sourcePath,
          line: 1,
          code: "guide.case.orphan",
          message: `No owning guide for ${sourcePath}. Add ${pagePathFor(sourcePath)} or move the case beside its guide.`,
        }),
    );
};

// Read declarations without importing test code (which may itself import bun:test).
const parseCases = async (sourcePath: string, content: string) => {
  const { default: ts } = await import("@typescript/typescript6");
  const file = ts.createSourceFile(sourcePath, content, ts.ScriptTarget.Latest, true);
  const lineOf = (node: TypeScript.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const fail = (node: TypeScript.Node, detail: string): never => {
    const line = lineOf(node);
    throw new GuideCaseError({
      sourcePath,
      line,
      code: "guide.case.invalid",
      message: `${sourcePath}:${line}: ${detail}`,
    });
  };
  const metadata = (node: TypeScript.Expression): unknown => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(metadata);
    if (ts.isObjectLiteralExpression(node)) return fields(node);
    return fail(node, "Use literal strings, numbers, arrays and objects for case metadata.");
  };
  const fields = (node: TypeScript.ObjectLiteralExpression, isCase = false) => {
    const values: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)))
        return fail(prop, "Use named properties in a case declaration.");
      const key = prop.name.text;
      if (Object.hasOwn(values, key) || key === "render" || key === "__proto__")
        return fail(prop, `Duplicate or reserved case property "${key}".`);
      if (isCase && key === "run") {
        const callback = prop.initializer;
        if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) || ts.isIdentifier(callback)))
          return fail(prop, "Use a function or a named callback for run.");
        values[key] = true;
      } else values[key] = metadata(prop.initializer);
    }
    return values;
  };
  const declaration = file.statements
    .filter(ts.isVariableStatement)
    .filter(
      (statement) =>
        statement.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) &&
        (statement.declarationList.flags & ts.NodeFlags.Const) !== 0,
    )
    .flatMap((statement) => statement.declarationList.declarations)
    .find((item) => ts.isIdentifier(item.name) && item.name.text === "cases");
  const init = declaration?.initializer;
  const array = init && ts.isSatisfiesExpression(init) ? init.expression : init;
  if (!array || !ts.isArrayLiteralExpression(array) || array.elements.length === 0)
    return fail(
      declaration ?? file,
      "Export a nonempty literal array with export const cases: readonly GuideCase[] = [...].",
    );

  return array.elements.map((node, index): GuideScenarioNode => {
    if (!ts.isObjectLiteralExpression(node)) return fail(node, "Declare each case as an object literal.");
    const { run, ...props } = fields(node, true);
    for (const key of ["id", "reason", "tags", "layer"]) {
      if (!Object.hasOwn(props, key)) return fail(node, `Missing case property "${key}".`);
    }
    if (!run) return fail(node, "Add a run callback returning an Effect.");
    if (typeof props.reason !== "string" || props.reason.length < 8)
      return fail(node, "Give the case a reason of at least eight characters.");
    let decoded: ScenarioProps;
    try {
      decoded = Schema.decodeUnknownSync(ScenarioProps)(
        { ...props, render: false },
        { onExcessProperty: "error" },
      );
    } catch (error) {
      return fail(node, error instanceof Error ? error.message : String(error));
    }
    if (decoded.tags?.some((tag) => /[\r\n,]/.test(tag)) || /[\r\n]/.test(decoded.skip?.reason ?? ""))
      return fail(node, "Use single-line tags and skip reasons. Put each tag in its own array entry.");
    const line = lineOf(node);
    return {
      ...decoded,
      line,
      body: [],
      steps: [],
      caseSource: { path: sourcePath, index, endLine: file.getLineAndCharacterOfPosition(node.end).line + 1 },
    };
  });
};

export const readGuideCases = async (root: string, page: string): Promise<readonly GuideScenarioNode[]> => {
  const path = casePathFor(page);
  const file = Bun.file(resolve(root, path));
  return (await file.exists()) ? parseCases(path, await file.text()) : [];
};

export const readExecutableGuide = async (root: string, path: string): Promise<GuideScenarioAst> => {
  const [content, cases] = await Promise.all([
    Bun.file(resolve(root, path)).text(),
    readGuideCases(root, path),
  ]);
  return parseGuideRoot(path, processor.parse(content), { cases });
};
