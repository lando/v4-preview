import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NIGHTLY_TIER_TESTS, UNIT_SHARD_COUNT } from "../../../scripts/test-selections.ts";
import {
  collectShardedTestFiles,
  isShardedUnitTest,
  localUnitTestCommand,
  localUnitTestCommands,
  runLocalUnitTests,
  selectUnitShard,
  unitShardCommands,
} from "../../../scripts/test-shards.ts";
import { TEST_TIMINGS_FILE } from "../../../scripts/test-timing-data.ts";
import { timingRefreshCommand } from "../../../scripts/update-test-timings.ts";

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
    const command = localUnitTestCommand(files);
    expect(command.slice(4)).toEqual(files.map((path) => `./${path}`));
    expect(command.slice(0, 4)).toEqual([process.execPath, "--no-orphans", "test", "--timeout=20000"]);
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

test("each Windows batch writes its own report when a results directory is set", async () => {
  const files = await collectShardedTestFiles();
  const results = await mkdtemp(join(tmpdir(), "lando-shard-results-"));
  process.env.LANDO_TEST_RESULTS_DIR = results;
  try {
    const outfiles = localUnitTestCommands(files, "win32", "unit").map((command) =>
      command.find((arg) => arg.startsWith("--reporter-outfile=")),
    );
    expect(outfiles.slice(0, 2)).toEqual([
      `--reporter-outfile=${join(results, "unit.xml")}`,
      `--reporter-outfile=${join(results, "unit.2.xml")}`,
    ]);
    expect(new Set(outfiles).size).toBe(outfiles.length);
  } finally {
    process.env.LANDO_TEST_RESULTS_DIR = undefined;
    await rm(results, { recursive: true, force: true });
  }
});

test("bounds Windows command lines while preserving every collected file exactly once", async () => {
  expect(() => localUnitTestCommands([], "linux")).toThrow("zero test files");
  expect(() => localUnitTestCommands([], "win32")).toThrow("zero test files");
  const files = await collectShardedTestFiles();
  const commands = localUnitTestCommands(files, "win32");
  expect(commands.length).toBeGreaterThan(1);
  expect(commands.flatMap((command) => command.slice(4))).toEqual(files.map((path) => `./${path}`));
  for (const command of commands) {
    expect(command.length).toBeGreaterThan(4);
    expect(command.reduce((size, arg) => size + arg.length * 2 + 3, 1)).toBeLessThanOrEqual(16_000);
  }
  expect(localUnitTestCommands(files, "linux")).toEqual([localUnitTestCommand(files)]);
  for (const laterCode of [0, 9]) {
    let calls = 0;
    const code = await runLocalUnitTests(files, async () => (calls++ === 0 ? 7 : laterCode), "win32");
    expect(calls).toBe(commands.length);
    expect(code).toBe(7);
  }
  expect(() => localUnitTestCommands(["x".repeat(16_000)], "win32")).toThrow("Windows command budget");
});

test("local, shard and timings commands select exact files rather than matching path suffixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "test-exact-selection-"));
  const file = "core/test/unit.test.ts";
  const otherShard = "core/test/other.test.ts";
  try {
    for (const [path, body] of [
      [file, 'test("intended unit", () => {});'],
      [otherShard, 'test("other shard", () => { throw new Error("other shard selected"); });'],
      [
        "docs/test/core/test/unit.test.ts",
        'test("excluded docs", () => { throw new Error("excluded fixture selected"); });',
      ],
    ] as const) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), `import { test } from "bun:test"; ${body}`);
    }
    for (const command of [
      localUnitTestCommand([file]),
      localUnitTestCommand(
        selectUnitShard(
          [otherShard, file],
          "1/2",
          new Map([
            [file, 2],
            [otherShard, 1],
          ]),
        ),
      ),
      timingRefreshCommand([file]),
    ]) {
      const child = Bun.spawn([...command], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const output = Bun.stripANSI(`${stdout}\n${stderr}`);
      expect(code, output).toBe(0);
      expect(output).toMatch(/^\s*1 pass\s*$/mu);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("timings can target a fresh candidate without changing the baseline or selecting path suffixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "test-timing-candidate-"));
  const file = "core/test/unit.test.ts";
  const candidate = "candidate timings.json";
  try {
    for (const path of [file, `docs/test/${file}`]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(
        join(root, path),
        'import { test } from "bun:test"; test("fixture", async () => { await Bun.sleep(5200); });',
      );
    }
    await writeFile(join(root, TEST_TIMINGS_FILE), "baseline bytes");
    const child = Bun.spawn([...timingRefreshCommand([file], candidate)], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = Bun.stripANSI(`${stdout}\n${stderr}`);
    expect(code, output).toBe(0);
    expect(output).toMatch(/^\s*1 pass\s*$/mu);
    expect(await Bun.file(join(root, TEST_TIMINGS_FILE)).text()).toBe("baseline bytes");
    const timings = await Bun.file(join(root, candidate)).json();
    expect(timings.version).toBe(1);
    expect(Object.keys(timings.files)).toEqual([file]);
    expect(timings.files[file]).toBeGreaterThanOrEqual(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("each unit command runs on runner-owned roots that are removed after its child exits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-shards-roots-"));
  const keys = [
    "LANDO_USER_DATA_ROOT",
    "LANDO_USER_CACHE_ROOT",
    "LANDO_USER_CONF_ROOT",
    "LANDO_SYSTEM_PLUGIN_ROOT",
  ];
  try {
    const probe = join(dir, "probe.test.ts");
    await writeFile(
      probe,
      'import { test } from "bun:test"; test("probe", () => { console.log("ROOT=" + (process.env.LANDO_USER_DATA_ROOT ?? "")); });',
    );
    const env = { ...process.env };
    for (const key of [...keys, "LANDO_TEST_USE_REAL_ROOTS"]) delete env[key];
    const runner = new URL("scripts/test-shards.ts", repoRoot).href;
    // --isolate keeps a tree the child's own preload would create, so only the runner can remove one.
    const command = [process.execPath, "test", "--isolate", probe];
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { runUnitTestCommand } from ${JSON.stringify(runner)};
         process.exitCode = await runUnitTestCommand(${JSON.stringify(command)});`,
      ],
      { cwd: fileURLToPath(repoRoot), env, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    const tree = dirname(/ROOT=(.+)/.exec(stdout)?.[1]?.trim() ?? "");
    expect(tree.startsWith(join(tmpdir(), "lando-test-roots-"))).toBe(true);
    expect(existsSync(tree)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
