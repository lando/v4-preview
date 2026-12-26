import { expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import ts from "@typescript/typescript6";
import type { GuideLintDiagnostic } from "../../../scripts/lint-guides.ts";
import { lintLandofileText } from "../../../scripts/lint-guides-yaml-fixtures.ts";
import { TEST_ROOT, collectTestFiles, isIntegrationTest } from "../../../scripts/test-selection-files.ts";

/**
 * The text of a string, a template, or a `[...].join("\n")` of them. Each `${...}` is a numbered placeholder
 * and any other list entry a comment. Landofiles built any other way (serialized objects, a header from a
 * helper, a rewritten file) are not seen, nor are the lines a helper, spread, or conditional adds.
 */
const textOf = (node: ts.Node): string | undefined => {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return node.templateSpans.reduce(
      (text, { literal }) => `${text}placeholder${literal.pos}${literal.text}`,
      node.head.text,
    );
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const { expression: list, name } = node.expression;
  const [separator] = node.arguments;
  if (name.text !== "join" || !ts.isArrayLiteralExpression(list)) return undefined;
  if (separator === undefined || !ts.isStringLiteral(separator) || separator.text !== "\n") return undefined;
  return list.elements.map((element) => textOf(element) ?? "# placeholder").join("\n");
};

/** Whether a placeholder may have caused the error: it is in the message, on the line, or in the key's value. */
const blamesPlaceholder = (text: string, { line, message }: GuideLintDiagnostic): boolean => {
  const lines = text.split("\n");
  // A schema error is always on line 1 and names a path such as `services.web.ports[0]` instead.
  const key = /([\w-]+)(?:\[\d+\])*: /u.exec(/^[\w.[\]-]+: /u.exec(message)?.[0] ?? "")?.[1];
  const suspects =
    key === undefined
      ? [line > 1 ? lines[line - 1] : undefined]
      : (text.match(new RegExp(`^[ -]*${key}:(?: .*|\\n.*)$`, "gmu")) ?? []);
  return [message, ...suspects].some((part) => part?.includes("placeholder"));
};

const check = (file: string, code: string) => {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const invalid: string[] = [];
  let checked = 0;
  const visit = (node: ts.Node): void => {
    const text = textOf(node);
    if (text === undefined || !/^(?:name|services):/mu.test(text) || !text.includes("\n")) {
      ts.forEachChild(node, visit);
      return;
    }
    // Another template engine's file is not YAML until it renders.
    if (/^template: (?!lando$)/mu.test(text)) return;
    const found: GuideLintDiagnostic[] = [];
    lintLandofileText({ sourcePath: file, content: text, form: "fragment", cwd: TEST_ROOT }, found);
    const errors = found.filter((error) => !blamesPlaceholder(text, error));
    if (found.length === 0 || errors.length > 0) checked += 1;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    invalid.push(...errors.map(({ message }) => `${file}:${line} ${message}`));
  };
  visit(source);
  return { checked, invalid };
};

test("every Landofile written out in an integration test or a live guide case is valid", async () => {
  const files = new Set((await collectTestFiles()).filter(isIntegrationTest));
  const read = (file: string) => Bun.file(resolve(TEST_ROOT, file)).text();
  for await (const file of new Bun.Glob("{docs,recipes}/**/*.cases.ts").scan({ cwd: TEST_ROOT }))
    if ((await read(file)).includes('layer: "e2e"')) files.add(file.replaceAll("\\", "/"));
  for (const file of [...files])
    for (const [, path = ""] of (await read(file)).matchAll(/from "(\.[^"]+\.ts)"/gu)) {
      const support = resolve(TEST_ROOT, dirname(file), path)
        .slice(TEST_ROOT.length + 1)
        .replaceAll("\\", "/");
      if (support.includes("/test/") && (await Bun.file(resolve(TEST_ROOT, support)).exists()))
        files.add(support);
    }
  const results = await Promise.all([...files].map(async (file) => check(file, await read(file))));
  expect(results.flatMap(({ invalid }) => invalid)).toEqual([]);
  // The scan must not quietly stop matching.
  expect(results.reduce((total, { checked }) => total + checked, 0)).toBeGreaterThanOrEqual(45);
});

test.each([
  ["a repeated key", '["name: a", `primary: ${web}`, "services:", "  web:", "  web:"].join("\\n")', 1],
  ["a removed key", "`name: ${name}\\nversion: '3.8'\\nservices: {}\\n`", 1],
  ["a marked file", '"# lando-lint: expect-invalid unknown key\\nname: a\\nnope: 1\\n"', 0],
  ["a value only a run knows", "`name: a\\nrouter:\\n  enabled: ${routed}\\n`", 0],
])("reports only what the source shows is wrong: %s", (_case, code, errors) => {
  expect(check("probe.ts", code).invalid).toHaveLength(errors);
});
