import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import { parseTestTimings } from "../../../scripts/test-timing-data.ts";
import { refreshTestTimings } from "../../../scripts/update-test-timings.ts";

const firstFile = "core/test/first file.test.ts";
const secondFile = "sdk/test/second.test.ts";
const files = [firstFile, secondFile];
const validCandidate = JSON.stringify({ version: 1, files: { [firstFile]: 0, [secondFile]: 12 } });

const withTempRoot = async (run: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(resolve(tmpdir(), "lando-test-timings-"));
  try {
    await writeFile(resolve(root, ".bun-test-timings.json"), "stale baseline");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("promotes a complete fresh timing candidate after the test command succeeds", async () => {
  await withTempRoot(async (root) => {
    for (const path of [...files, `docs/test/${firstFile}`]) {
      const absolute = resolve(root, path);
      await mkdir(dirname(absolute), { recursive: true });
      // The selected fixture must exceed Bun's default 5s timeout to exercise the runner's override.
      const body =
        path === firstFile
          ? "await Bun.sleep(5200);"
          : path === secondFile
            ? ""
            : 'throw new Error("matched an unselected suffix");';
      await writeFile(absolute, `import { test } from "bun:test"; test("fixture", async () => { ${body} });`);
    }
    const exitCode = await refreshTestTimings({ files, repoRoot: root });
    expect(exitCode).toBe(0);
    const baseline = resolve(root, ".bun-test-timings.json");
    expect([...parseTestTimings(await Bun.file(baseline).json(), baseline).keys()].sort()).toEqual(files);
    expect((await readdir(root)).sort()).toEqual([".bun-test-timings.json", "core", "docs", "sdk"]);
  });
}, 30_000);

test("a failed test command cannot promote a plausible partial candidate", async () => {
  await withTempRoot(async (root) => {
    const exitCode = await refreshTestTimings({
      files,
      repoRoot: root,
      runTests: async (_, { timingsPath }) => {
        await writeFile(timingsPath, validCandidate);
        return 7;
      },
    });
    expect(exitCode).toBe(7);
    expect(await readFile(resolve(root, ".bun-test-timings.json"), "utf8")).toBe("stale baseline");
    expect(await readdir(root)).toEqual([".bun-test-timings.json"]);
  });
});

for (const [name, contents] of [
  ["missing", undefined],
  ["empty", ""],
  ["malformed", "{"],
  ["wrong version", JSON.stringify({ version: 2, files: { [firstFile]: 1, [secondFile]: 2 } })],
  ["empty files", JSON.stringify({ version: 1, files: {} })],
  ["partial coverage", JSON.stringify({ version: 1, files: { [firstFile]: 1 } })],
  ["unexpected path", JSON.stringify({ version: 1, files: { [firstFile]: 1, third: 2 } })],
  ["invalid duration", JSON.stringify({ version: 1, files: { [firstFile]: -1, [secondFile]: 2 } })],
] as const) {
  test(`rejects ${name} output without touching the baseline`, async () => {
    await withTempRoot(async (root) => {
      await expect(
        refreshTestTimings({
          files,
          repoRoot: root,
          runTests: async (_, { timingsPath }) => {
            if (contents !== undefined) {
              await writeFile(timingsPath, contents);
            }
            return 0;
          },
        }),
      ).rejects.toThrow();
      expect(await readFile(resolve(root, ".bun-test-timings.json"), "utf8")).toBe("stale baseline");
      expect(await readdir(root)).toEqual([".bun-test-timings.json"]);
    });
  });
}

test("an empty collection never starts a test command", async () => {
  await withTempRoot(async (root) => {
    await expect(refreshTestTimings({ files: [], repoRoot: root, runTests: async () => 0 })).rejects.toThrow(
      "zero test files",
    );
    expect(await readdir(root)).toEqual([".bun-test-timings.json"]);
  });
});
