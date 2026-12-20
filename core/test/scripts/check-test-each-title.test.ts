import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runRuleSet } from "../../../scripts/boundary/engine.ts";
import { testEachTitleRule } from "../../../scripts/boundary/rules/test-each-title.ts";

/** Fixture files; a line ending in `// refused` is one the rule must report, every other line passes. */
const fixtures = {
  "core/test/titles.test.ts": `import { test } from "bun:test";
test.each([1, 2])("numeric %s", () => {}); // refused
test.each([1.5, -1, "Infinity", null])("mixed %s", () => {}); // refused
test.each([[403, "auth"]])("tuple %i as %s", () => {}); // refused
test.each([[403, "auth"]])("tuple %s as %s", () => {}); // refused
test.each(["a", "b"])("strings %s", () => {});
test.each([1, 2])("numeric %p", () => {});
test.each([1, 2])("numeric %d", () => {});
test.each([true, false])("boolean %s", () => {});
const rows = [1, 2];
test.each(rows)("indirect %s", () => {});
test.skipIf(true).each([1, 2])("chained %s", () => {}); // refused
test.each([1, 2])("int %i", () => {}); // refused
test.each([[1, "a"]])("pct %% then %s %s", () => {}); // refused
test.each(["a" + 1])("concat %s", () => {});
test.each([Number.parseInt])("fn %s", () => {});
`,
} as const;

const refusedLines = (): ReadonlyArray<string> =>
  Object.entries(fixtures).flatMap(([file, text]) =>
    text.split("\n").flatMap((line, index) => (line.endsWith("// refused") ? [`${file}:${index + 1}`] : [])),
  );

describe("test-each-title boundary rule", () => {
  test("refuses %s titles at numeric row positions only", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-test-each-title-"));
    try {
      for (const [file, text] of Object.entries(fixtures)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }

      const result = (await runRuleSet([testEachTitleRule], root)).get(testEachTitleRule.id);

      expect(result?.violations.map((violation) => `${violation.file}:${violation.line}`).sort()).toEqual(
        refusedLines().toSorted(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
