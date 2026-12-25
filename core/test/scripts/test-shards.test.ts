import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJUnitReport } from "../../../scripts/test-results.ts";
import { NIGHTLY_TIER_TESTS, UNIT_SHARD_COUNT } from "../../../scripts/test-selections.ts";
import {
  collectShardedTestFiles,
  isShardedUnitTest,
  runUnitTestFiles,
  selectUnitShard,
  unitShardCommands,
} from "../../../scripts/test-shards.ts";

const repoRoot = new URL("../../..", import.meta.url);

describe("test shards", () => {
  test("prints the CI shard commands without running tests", () => {
    expect(UNIT_SHARD_COUNT).toBe(4);
    expect(unitShardCommands()).toEqual([
      "bun run test:unit:shard 1/4",
      "bun run test:unit:shard 2/4",
      "bun run test:unit:shard 3/4",
      "bun run test:unit:shard 4/4",
    ]);
  });

  test("keeps the collector exclusion set", async () => {
    expect(isShardedUnitTest("core/test/cli/foo.integration.test.ts")).toBe(false);
    expect(isShardedUnitTest("core/test/library/api.test.ts")).toBe(false);
    expect(isShardedUnitTest("sdk/test/library/api.test.ts")).toBe(false);
    expect(isShardedUnitTest("core/test/recipes/foo.test.ts")).toBe(false);
    expect(isShardedUnitTest("core/test/cli/init.canonical-recipes.test.ts")).toBe(false);
    for (const path of NIGHTLY_TIER_TESTS) {
      expect(isShardedUnitTest(path)).toBe(false);
    }
    expect(isShardedUnitTest("core/test/cli/setup.test.ts")).toBe(true);
    expect(isShardedUnitTest("plugins/provider-podman/test/desktop.test.ts")).toBe(true);
    expect(isShardedUnitTest("plugins/provider-podman/test/desktop.integration.test.ts")).toBe(false);
    expect(isShardedUnitTest("docs/test/frames.test.ts")).toBe(false);

    const files = await collectShardedTestFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(new Set(files).size).toBe(files.length);
    expect(files).toContain("plugins/provider-podman/test/desktop.test.ts");
    expect(files).toContain("scripts/bench-paired.test.ts");
    expect(files.some((file) => file.startsWith("docs/test/"))).toBe(false);
    expect(files.filter((file) => file.endsWith(".integration.test.ts"))).toEqual([]);
    for (const provider of ["lando", "docker", "podman"]) {
      expect(files).toContain(`plugins/provider-${provider}/test/contract.test.ts`);
      expect(isShardedUnitTest(`plugins/provider-${provider}/test/contract.integration.test.ts`)).toBe(false);
    }
    expect(files.some((file) => file.startsWith("core/test/library/"))).toBe(false);
    expect(files.some((file) => file.startsWith("sdk/test/library/"))).toBe(false);
    expect(files.some((file) => file.startsWith("core/test/recipes/"))).toBe(false);
    expect(files).not.toContain("core/test/cli/init.canonical-recipes.test.ts");
    for (const path of NIGHTLY_TIER_TESTS) {
      expect(files).not.toContain(path);
    }
  });

  test("balances a heavy file away from its path neighbors and assigns untimed files", () => {
    const files = ["new", "d", "c", "b", "a"];
    const timings = new Map([
      ["a", 10],
      ["b", 16],
      ["c", 30],
      ["d", 20],
    ]);
    expect(["1/3", "2/3", "3/3"].map((spec) => selectUnitShard(files, spec, timings))).toEqual([
      ["c"],
      ["b", "d"],
      ["a", "new"],
    ]);
  });
});

const spacedFile = "core/test/unit with space.test.ts";
const otherShard = "core/test/other.test.ts";
const passingTest = 'import { test } from "bun:test"; test("present", () => {});';

/** Run `runUnitTestFiles` in its own process, so `env` also sets that process's temp directory. */
const runInChild = async (cwd: string, files: readonly string[], env: NodeJS.ProcessEnv) => {
  const runner = new URL("scripts/test-shards.ts", repoRoot).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { runUnitTestFiles } from ${JSON.stringify(runner)};
       process.exitCode = await runUnitTestFiles(${JSON.stringify(files)}, { cwd: process.cwd(), resultsOwner: "unit" });`,
    ],
    { cwd, env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, output: `${stdout}\n${stderr}` };
};

test.each([
  {
    name: "selected shard",
    files: selectUnitShard(
      [otherShard, spacedFile],
      "1/2",
      new Map([
        [spacedFile, 2],
        [otherShard, 1],
      ]),
    ),
    expected: 0,
  },
  { name: "failing local selection", files: [spacedFile, otherShard], expected: 1 },
])(
  "$name runs exact files, reports them, and releases the test list and roots",
  async ({ files, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "test-exact-selection-"));
    try {
      const scratch = join(root, "scratch space");
      await mkdir(scratch);
      for (const [path, body] of [
        [spacedFile, 'test("intended", () => console.log("ROOT=" + process.env.LANDO_USER_DATA_ROOT));'],
        [
          otherShard,
          'test("intentional failure", () => { throw new Error("intentional fixture failure"); });',
        ],
        [`docs/test/${spacedFile}`, 'test("excluded docs", () => { throw new Error("matched a suffix"); });'],
      ] as const) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), `import { test } from "bun:test"; ${body}`);
      }
      const results = join(root, "fresh", "nested results");
      const { code, stdout, output } = await runInChild(root, files, {
        ...process.env,
        TMPDIR: scratch,
        TEMP: scratch,
        TMP: scratch,
        LANDO_TEST_RESULTS_DIR: results,
        LANDO_USER_DATA_ROOT: undefined,
        LANDO_TEST_USE_REAL_ROOTS: undefined,
      });
      expect(code, output).toBe(expected);
      expect(await readdir(results)).toEqual(["unit.xml"]);
      const reports = parseJUnitReport(await Bun.file(join(results, "unit.xml")).text());
      expect(reports.map(({ file, status }) => [file, status])).toEqual(
        expected === 0
          ? [[spacedFile, "pass"]]
          : [
              [spacedFile, "pass"],
              [otherShard, "fail"],
            ],
      );
      expect(dirname(/ROOT=(.+)/u.exec(stdout)?.[1]?.trim() ?? "")).toStartWith(
        join(scratch, "lando-test-roots-"),
      );
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("rejects a missing fixture even if another selected file can pass", async () => {
  const root = await mkdtemp(join(tmpdir(), "test-missing-selection-"));
  try {
    await Bun.write(join(root, "present.test.ts"), passingTest);
    await expect(runUnitTestFiles(["present.test.ts", "missing.test.ts"], { cwd: root })).rejects.toThrow(
      "missing.test.ts",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runs when the configured temp directory is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "test-missing-temp-"));
  try {
    await Bun.write(join(root, "present.test.ts"), passingTest);
    const missing = join(root, "missing");
    const { code, output } = await runInChild(root, ["present.test.ts"], {
      ...process.env,
      TMPDIR: missing,
      TEMP: missing,
      TMP: missing,
      LANDO_TEST_RESULTS_DIR: undefined,
    });
    expect(code, output).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
