import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJUnitReport, resultsOwner, testResultsFlags } from "../../../scripts/test-results.ts";

test("runners add no reporter flags unless a results directory is set", () => {
  expect(testResultsFlags("unit", {})).toEqual([]);
});

test("report files name their owner, including a Windows batch's numbered report", () => {
  expect(["unit.xml", "unit.2.xml", "provider-contract-lando.xml", "notes.txt"].map(resultsOwner)).toEqual([
    "unit",
    "unit",
    "provider-contract-lando",
    undefined,
  ]);
});

test("reads outcomes, describe paths, lines, and escaped names from Bun's JUnit report", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-junit-"));
  try {
    await writeFile(
      join(root, "sample.test.ts"),
      `import { describe, expect, test } from "bun:test";
test("top & <odd> \\"name\\" # hash", () => {});
test.skip("skipped", () => {});
test.todo("later");
test("fails", () => expect(1).toBe(2));
describe("outer", () => {
  describe("inner", () => {
    test("leaf", () => {});
  });
  test.if(false)("conditional", () => {});
});
`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        ...testResultsFlags("sample", { LANDO_TEST_RESULTS_DIR: join(root, "out") }),
        "./sample.test.ts",
      ],
      { cwd: root, stdout: "ignore", stderr: "ignore" },
    );
    expect(await child.exited).toBe(1);
    expect(parseJUnitReport(await Bun.file(join(root, "out", "sample.xml")).text())).toEqual([
      { file: "sample.test.ts", name: 'top & <odd> "name" # hash', line: 2, status: "pass" },
      { file: "sample.test.ts", name: "skipped", line: 3, status: "skip" },
      { file: "sample.test.ts", name: "later", line: 4, status: "todo" },
      { file: "sample.test.ts", name: "fails", line: 5, status: "fail" },
      { file: "sample.test.ts", name: "outer > inner > leaf", line: 8, status: "pass" },
      { file: "sample.test.ts", name: "outer > conditional", line: 10, status: "skip" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
