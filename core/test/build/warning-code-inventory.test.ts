import { expect, test } from "bun:test";
import { posix, resolve } from "node:path";
import { COMMAND_WARNING_CODES } from "@lando/sdk/schema";
import ts from "@typescript/typescript6";
import { ALL_PACKAGE_SOURCE_ROOTS } from "../../../scripts/boundary/workspace-roots.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const republisher = "engine/src/services/republish-command-warnings.ts";
const republisherModule = posix.basename(republisher, ".ts");
const rawEventOwners = new Set([
  "renderer/src/runtime.ts",
  "plugins/renderer-lando/src/renderer-service.ts",
  republisher,
]);
const republishCallers = new Set([
  "engine/src/providers/provider-advisories.ts", // Provider advisories
  "engine/src/config-write/document.ts", // Captured config warnings
]);

const importsRepublisher = (node: ts.Node, file: string): boolean => {
  if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
    return (node.propertyName ?? node.name).text === "republishCommandWarnings";
  }
  if (!ts.isStringLiteralLike(node) || !node.text.includes(republisherModule)) return false;
  if (posix.join(posix.dirname(file), `${node.text.replace(/\.(ts|js)$/u, "")}.ts`) !== republisher)
    return false;
  const parent = node.parent;
  if (ts.isImportDeclaration(parent)) {
    const bindings = parent.importClause?.namedBindings;
    return bindings !== undefined && ts.isNamespaceImport(bindings);
  }
  if (ts.isExportDeclaration(parent))
    return !parent.exportClause || ts.isNamespaceExport(parent.exportClause);
  return (
    ts.isCallExpression(parent) &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && parent.expression.text === "require"))
  );
};

const scanWarnings = (file: string, text: string) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const raw: number[] = [];
  const republishImports: number[] = [];
  const codes = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isStringLiteralLike(node) && node.text.startsWith("LANDO_")) codes.add(node.text);
    if (importsRepublisher(node, file)) {
      republishImports.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    if (
      (ts.isPropertyAssignment(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        node.name.text === "_tag" &&
        ts.isStringLiteralLike(node.initializer) &&
        node.initializer.text === "message.warn") ||
      (ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "make" &&
        (ts.isPropertyAccessExpression(node.expression.expression)
          ? node.expression.expression.name
          : node.expression.expression
        ).getText(source) === "MessageWarnEvent")
    ) {
      raw.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { raw, codes, republishImports };
};

test("shipped publishers use typed warnings, only external sources republish, and every code is used", async () => {
  const unused = new Set(Object.keys(COMMAND_WARNING_CODES));
  const unexpected: string[] = [];
  const unexpectedImports: string[] = [];
  for (const root of [...ALL_PACKAGE_SOURCE_ROOTS, "core/bin"]) {
    if (root === "docs/src") continue;
    for await (const path of new Bun.Glob(`${root}/**/*.{ts,tsx,js}`).scan({ cwd: repoRoot })) {
      const file = path.replaceAll("\\", "/");
      if (file.endsWith(".d.ts")) continue;
      const text = await Bun.file(resolve(repoRoot, path)).text();
      if (
        !/LANDO_|MessageWarnEvent|message\.warn|republishCommandWarnings/u.test(text) &&
        !text.includes(republisherModule)
      )
        continue;
      const { raw, codes, republishImports } = scanWarnings(file, text);
      if (file !== "sdk/src/schema/command-warning-codes.ts") {
        // For LANDO_MESSAGE_WARN the shipped use is its fallback definition, not a publisher.
        for (const code of codes) unused.delete(code);
      }
      if (!republishCallers.has(file)) {
        for (const line of republishImports) unexpectedImports.push(`${file}:${line}`);
      }
      if (!file.startsWith("sdk/src/events/") && !rawEventOwners.has(file)) {
        for (const line of raw) unexpected.push(`${file}:${line}`);
      }
    }
  }
  expect({
    rawPublishers: unexpected.sort(),
    republishImports: unexpectedImports.sort(),
    unusedCodes: [...unused].sort(),
  }).toEqual({ rawPublishers: [], republishImports: [], unusedCodes: [] });
});

test("only constructed raw events and runtime code literals count", () => {
  const { raw, codes } = scanWarnings(
    "sample.ts",
    [
      "// MessageWarnEvent.make({}); LANDO_IN_COMMENT",
      'type Warning = { _tag: "message.warn"; code: "LANDO_IN_TYPE" };',
      'commandWarningEvent({ code: "LANDO_TYPED", message }, timestamp);',
      "events.publish(Events.MessageWarnEvent.make({ body, timestamp }));",
      "events.publish({ '_tag': 'message.warn', body, timestamp });",
      "MessageWarnEvent.make({ body, timestamp });",
    ].join("\n"),
  );
  expect(raw).toEqual([4, 5, 6]);
  expect([...codes]).toEqual(["LANDO_TYPED"]);
});
