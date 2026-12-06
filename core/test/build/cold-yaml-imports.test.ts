import { expect, test } from "bun:test";
import { dirname, resolve, sep } from "node:path";
import ts from "@typescript/typescript6";

test("the cold-safe YAML namespace imports only its own modules", async () => {
  const root = resolve(import.meta.dir, "../../../sdk/src/yaml");
  const violations: string[] = [];
  for await (const name of new Bun.Glob("**/*.ts").scan({ cwd: root })) {
    const file = resolve(root, name);
    const text = await Bun.file(file).text();
    const dependencies = ts.preProcessFile(text, true, true);
    for (const { fileName } of dependencies.importedFiles) {
      if (!fileName.startsWith(".") || !resolve(dirname(file), fileName).startsWith(root + sep)) {
        violations.push(`${name}: ${fileName}`);
      }
    }
  }
  expect(violations).toEqual([]);
});
