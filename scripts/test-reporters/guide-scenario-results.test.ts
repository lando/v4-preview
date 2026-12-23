import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TEST_RESULTS_DIR_ENV, parseJUnitReport } from "../test-results.ts";

test("guide runner writes pass, skip, and failure results even when the run fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "guide-scenario-results-"));
  try {
    const plan = "test/scenarios/generated/guides/example/plan.test.ts";
    const check = "test/scenarios/generated/guides/example/check.test.ts";
    await mkdir(join(root, dirname(plan)), { recursive: true });
    await writeFile(
      join(root, plan),
      'import { test } from "bun:test";\ntest("plan", () => {});\ntest.skip("platform only", () => {});\n',
    );
    await writeFile(
      join(root, check),
      'import { expect, test } from "bun:test";\ntest("check", () => expect(1).toBe(2));\n',
    );

    const results = join(root, "results");
    const child = Bun.spawnSync(
      [process.execPath, "run", join(import.meta.dir, "run-guide-scenarios.ts"), `./${plan}`, `./${check}`],
      { cwd: root, env: { ...process.env, [TEST_RESULTS_DIR_ENV]: results }, stdout: "pipe", stderr: "pipe" },
    );

    expect(child.exitCode).toBe(1);
    const report = await Bun.file(join(results, "guide-scenarios.xml")).text();
    const outcomes = parseJUnitReport(report)
      .map(({ file, name, status }) => [file, name, status])
      .toSorted();
    expect(outcomes).toEqual([
      [check, "check", "fail"],
      [plan, "plan", "pass"],
      [plan, "platform only", "skip"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
