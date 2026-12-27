import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const supportModule = resolve(import.meta.dirname, "../_support/compiled-cli.ts");

const withFixture = async (run: (root: string, scratch: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "compiled-cli-cache-test-"));
  const scratch = join(root, "scratch");
  try {
    await mkdir(scratch);
    await run(root, scratch);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const createCheckout = async (checkout: string) => {
  const support = join(checkout, "core", "test", "_support");
  const scripts = join(checkout, "scripts");
  await mkdir(support, { recursive: true });
  await mkdir(scripts);
  await cp(supportModule, join(support, "compiled-cli.ts"));
  await writeFile(
    join(scripts, "build-compiled-binary.ts"),
    `import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const output = process.argv[process.argv.indexOf("--outfile") + 1];
await mkdtemp(join(tmpdir(), "compiler-assets-"));
await Bun.write(output, process.env.FIXTURE_BUILD_CONTENTS);
if (process.env.FIXTURE_BUILD_CONTENTS === "failed") process.exit(1);
`,
  );
  await writeFile(
    join(checkout, "run.ts"),
    `import { ensureCompiledCli } from "./core/test/_support/compiled-cli.ts";
const binary = await ensureCompiledCli();
process.env.FIXTURE_BUILD_CONTENTS = "duplicate build";
if (await ensureCompiledCli() !== binary) throw new Error("memoized path changed");
console.log(binary);
`,
  );
};

const runCheckout = async (checkout: string, scratch: string, contents: string, override?: string) => {
  const env = {
    ...process.env,
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    FIXTURE_BUILD_CONTENTS: contents,
    LANDO_TEST_COMPILED_CLI: override,
  };
  const child = Bun.spawn({
    cmd: [process.execPath, "run.ts"],
    cwd: checkout,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  if (exitCode !== 0) throw new Error(stderr);
  return stdout.trim();
};

const git = (cwd: string, ...args: string[]) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const child = Bun.spawnSync({
    cmd: ["git", "-c", "core.hooksPath=.", "-c", "commit.gpgsign=false", ...args],
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
};

test("removing a disposable worktree reclaims the CLI and abandoned staging", async () => {
  await withFixture(async (root, scratch) => {
    const main = join(root, "main");
    const worktree = join(root, "worktree");
    await createCheckout(main);
    await cp(resolve(import.meta.dirname, "../../../.gitignore"), join(main, ".gitignore"));
    git(main, "init", "--template=");
    git(main, "add", ".");
    git(
      main,
      "-c",
      "user.name=Compiled CLI fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-m",
      "Fixture",
    );
    git(main, "worktree", "add", "--detach", worktree);

    const canary = join(scratch, "unrelated");
    await writeFile(canary, "temporary canary");
    const sibling = await runCheckout(main, scratch, "sibling binary");
    const initial = await runCheckout(worktree, scratch, "initial build");
    expect(await Bun.file(initial).text()).toBe("initial build");
    const staging = join(dirname(initial), ".build-interrupted");
    await mkdir(staging);
    const partial = join(staging, "partial");
    await writeFile(partial, "incomplete build");

    git(main, "worktree", "remove", worktree);
    expect(await Bun.file(initial).exists()).toBe(false);
    expect(await Bun.file(partial).exists()).toBe(false);
    expect(await Bun.file(sibling).text()).toBe("sibling binary");
    expect(await Bun.file(canary).text()).toBe("temporary canary");
    expect(await readdir(scratch)).toEqual(["unrelated"]);

    git(main, "worktree", "add", "--detach", worktree);
    const replacement = await runCheckout(worktree, scratch, "replacement build");
    expect(await Bun.file(replacement).text()).toBe("replacement build");
  });
});

test("a valid compiled CLI override bypasses the disposable cache", async () => {
  await withFixture(async (root, scratch) => {
    const checkout = join(root, "checkout");
    await createCheckout(checkout);
    const core = join(checkout, "core");
    const before = (await readdir(core)).sort();
    const override = join(root, "my-cli");
    await writeFile(override, "configured binary");

    expect(await runCheckout(checkout, scratch, "unexpected build", override)).toBe(override);
    expect(await Bun.file(override).text()).toBe("configured binary");
    expect((await readdir(core)).sort()).toEqual(before);
    expect(await readdir(scratch)).toEqual([]);
  });
});

test.each([".cache", ".cache/lando-test-compiled-cli"])(
  "refuses to build through a linked %s",
  async (directory) => {
    await withFixture(async (root, scratch) => {
      const checkout = join(root, "checkout");
      const external = join(root, "external-cache");
      await createCheckout(checkout);
      await mkdir(external);
      const canary = join(external, "unrelated");
      await writeFile(canary, "external canary");
      const link = join(checkout, "core", directory);
      await mkdir(dirname(link), { recursive: true });
      await symlink(external, link, "junction");

      await expect(runCheckout(checkout, scratch, "unexpected build")).rejects.toThrow(
        "Expected a checkout-local directory",
      );
      expect(await readdir(external)).toEqual(["unrelated"]);
      expect(await Bun.file(canary).text()).toBe("external canary");
    });
  },
);

test("removes partial output when compilation fails", async () => {
  await withFixture(async (root, scratch) => {
    const checkout = join(root, "checkout");
    await createCheckout(checkout);
    const binary = await runCheckout(checkout, scratch, "original build");

    await expect(runCheckout(checkout, scratch, "failed")).rejects.toThrow("exit code 1");
    expect(await readdir(dirname(binary))).toEqual([basename(binary)]);
    expect(await Bun.file(binary).text()).toBe("original build");
  });
});
