import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildWithCompiledBinarySourceReceipt,
  readCompiledBinarySourceReceipt,
} from "./compiled-binary-source-receipt.ts";
import { LiveTestBinaryError } from "./live-test-binary.ts";
import { runWithLiveTestRoots } from "./live-test-roots.ts";

const source = "core/src/cli.ts";
const binaryName = process.platform === "win32" ? "lando.exe" : "lando";

const fixture = async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-live-freshness-"));
  const binary = join(cwd, "core", "dist", binaryName);
  const put = async (path: string, content: string) => {
    const file = join(cwd, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  const git = (...args: readonly string[]) => {
    const child = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  };
  const writeBinary = async (path = binary) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture executable");
    await chmod(path, 0o755);
  };
  try {
    git("init", "-q");
    await put(".gitignore", "dist/\ncore/src/generated/\n");
    await put("tsconfig.base.json", "{}\n");
    await put(source, "export const edited = false;\n");
    await put("core/src/generated/commands.ts", "export const commands = [];\n");
    await put("core/test/cli.test.ts", "export {};\n");
    await put("docs/contributing/ci.md", "# Tests\n");
    await put("recipes/example/README.mdx", "# Recipe guide\n");
    git("add", ".");
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
  return {
    cwd,
    binary,
    put,
    writeBinary,
    build: () => buildWithCompiledBinarySourceReceipt(cwd, binary, writeBinary),
    [Symbol.asyncDispose]: () => rm(cwd, { recursive: true, force: true }),
  };
};

const refuse = (step: string) => async (): Promise<never> => {
  throw new Error(`${step} must not run`);
};

test.each(["Git cannot list sources", "sources changed during the build"] as const)(
  "keeps the rebuilt binary unstamped when %s",
  async (failure) => {
    await using tree = await fixture();
    await tree.build();
    if (failure === "Git cannot list sources") {
      await rename(join(tree.cwd, ".git"), join(tree.cwd, "disabled-git"));
    }
    const warning = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await buildWithCompiledBinarySourceReceipt(tree.cwd, tree.binary, async () => {
        expect(await readCompiledBinarySourceReceipt(tree.binary)).toBeUndefined();
        if (failure === "sources changed during the build") {
          await tree.put(source, "export const modifiedDuringBuild = true;\n");
        }
        await writeFile(tree.binary, "rebuilt executable");
      });

      expect(await readFile(tree.binary, "utf8")).toBe("rebuilt executable");
      expect(await readCompiledBinarySourceReceipt(tree.binary)).toBeUndefined();
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls[0]?.[0]).toEqual(expect.stringContaining(tree.binary));
      expect(warning.mock.calls[0]?.[0]).not.toMatch(/[\r\n]/u);
    } finally {
      warning.mockRestore();
    }
  },
);

test.each([
  ["fresh", undefined],
  ["after a test-only edit", "core/test/cli.test.ts"],
  ["after a docs-only edit", "docs/contributing/ci.md"],
  ["after a recipe guide edit", "recipes/example/README.mdx"],
] as const)("admits a build %s", async (_name, changedPath) => {
  await using tree = await fixture();
  await tree.build();
  if (changedPath !== undefined) await tree.put(changedPath, "changed file\n");

  const status = await runWithLiveTestRoots(
    {
      live: true,
      cwd: tree.cwd,
      env: { LANDO_TEST_PODMAN_SOCKET: "/unused.sock", LANDO_TEST_USE_REAL_ROOTS: "1" },
    },
    async (env) => {
      expect(env.LANDO_SCENARIO_E2E_BINARY).toBe(tree.binary);
      return 7;
    },
    refuse("retirement"),
    refuse("setup"),
  );
  expect(status).toBe(7);
});

test.each([
  ["a tracked source was edited", source, false],
  ["an untracked source was added with caller-owned roots", "core/src/added.ts", true],
  ["an ignored generated input changed", "core/src/generated/commands.ts", false],
  ["shared TypeScript settings changed", "tsconfig.base.json", true],
] as const)("refuses to run when %s", async (_name, changedPath, callerRoots) => {
  await using tree = await fixture();
  await tree.build();
  await tree.put(changedPath, "export const changed = true;\n");

  const result = runWithLiveTestRoots(
    {
      live: true,
      cwd: tree.cwd,
      env: callerRoots
        ? { LANDO_TEST_PODMAN_SOCKET: "/unused.sock", LANDO_TEST_USE_REAL_ROOTS: "1" }
        : { LANDO_TEST_PODMAN_SOCKET: "/unused.sock" },
    },
    refuse("tests"),
    refuse("retirement"),
    refuse("setup"),
  );
  await expect(result).rejects.toBeInstanceOf(LiveTestBinaryError);
  await expect(result).rejects.toMatchObject({
    path: tree.binary,
    reason: "stale",
    message: expect.stringContaining("(cd core && bun run build)"),
  });
});

test("refuses an unstamped default build, but admits a downloaded override without a stamp", async () => {
  await using tree = await fixture();
  await tree.writeBinary();
  const artifact = join(tree.cwd, "download", binaryName);
  await tree.writeBinary(artifact);
  const env = { LANDO_TEST_PODMAN_SOCKET: "/unused.sock", LANDO_TEST_USE_REAL_ROOTS: "1" };

  await expect(
    runWithLiveTestRoots({ live: true, cwd: tree.cwd, env }, refuse("tests")),
  ).rejects.toMatchObject({ reason: "unrecorded", path: tree.binary });
  const status = await runWithLiveTestRoots(
    { live: false, checkBinary: true, cwd: tree.cwd, env: { ...env, LANDO_SCENARIO_E2E_BINARY: artifact } },
    async (childEnv) => {
      expect(childEnv.LANDO_SCENARIO_E2E_BINARY).toBe(artifact);
      return 7;
    },
  );
  expect(status).toBe(7);
});

test.each(["stale", "unrecorded"] as const)(
  "naming the default build in the override does not admit a %s one",
  async (reason) => {
    await using tree = await fixture();
    if (reason === "stale") {
      await tree.build();
      await tree.put(source, "export const edited = true;\n");
    } else await tree.writeBinary();
    const result = runWithLiveTestRoots(
      { live: false, checkBinary: true, cwd: tree.cwd, env: { LANDO_SCENARIO_E2E_BINARY: tree.binary } },
      refuse("tests"),
    );
    await expect(result).rejects.toMatchObject({ reason, path: tree.binary });
  },
);

test("says why the sources could not be checked instead of asking for a rebuild", async () => {
  await using tree = await fixture();
  await tree.build();
  await rename(join(tree.cwd, ".git"), join(tree.cwd, "disabled-git"));
  const result = runWithLiveTestRoots(
    { live: false, checkBinary: true, cwd: tree.cwd, env: {} },
    refuse("tests"),
  );
  await expect(result).rejects.toMatchObject({
    reason: "unverified",
    message: expect.stringContaining("not a git repository"),
  });
  await expect(result).rejects.not.toMatchObject({ message: expect.stringContaining("bun run build") });
});

test("refuses overwritten binary bytes even when the stamped sources are current", async () => {
  await using tree = await fixture();
  await tree.build();
  const original = await readFile(tree.binary, "utf8");
  await writeFile(tree.binary, `!${original.slice(1)}`);

  const result = runWithLiveTestRoots(
    {
      live: true,
      cwd: tree.cwd,
      env: { LANDO_TEST_PODMAN_SOCKET: "/unused.sock", LANDO_TEST_USE_REAL_ROOTS: "1" },
    },
    refuse("tests"),
  );
  await expect(result).rejects.toMatchObject({ reason: "replaced", path: tree.binary });
});
