import { expect } from "bun:test";
import { lstat, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { gitHeadInfo, gitLocalIgnored } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

// Have the host Git reject the option just as Git before 2.38 would.
const filterCommand = async (parent: string, mode: "smudge" | "clean") => {
  const script = join(parent, "expand-filter.js");
  if (!(await Bun.file(script).exists()))
    await writeFile(
      script,
      `const mode = process.argv[2];\nconst input = await Bun.stdin.text();\nprocess.stdout.write(mode === "smudge" ? "EXPANDED:" + input : input.replace(/^EXPANDED:/, ""));\n`,
    );
  const quote = (value: string) => `'${value.split(/[\\/]/u).join("/").replaceAll("'", "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(script)} ${mode}`;
};

fixture("keeps clean metadata for mode-like filenames", async ({ root, git, run, host }) => {
  const name = process.platform === "win32" ? "160000 file" : "160000 file\t160000 name\n160000 fake";
  await writeFile(join(root, name), "ordinary file\n");
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "Track ordinary file");
  const head = await git(root, "rev-parse", "HEAD");
  expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
});

fixture(
  "reports metadata despite an unavailable configured checkout filter",
  async ({ root, git, run, host }) => {
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=parent\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select filter");
    await git(root, "config", "filter.parent.required", "true");
    const head = await git(root, "rev-parse", "HEAD");
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
  },
);

fixture(
  "observes checkpoint Git metadata without updating the index and checks the actual ignore rules",
  async ({ parent, root, head, git, run, host }) => {
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
    await git(root, "checkout", "--detach", "HEAD");
    await writeFile(join(root, "tracked.txt"), "modified\n");
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "exclude"), ".lando.local.yml\n");
    const index = join(root, ".git", "index");
    const indexContents = await readFile(index);
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, dirty: true });
    expect(await readFile(index)).toEqual(indexContents);
    expect(await run(gitHeadInfo(host, parent))).toBeUndefined();
    expect(await run(gitLocalIgnored(root))).toBe(true);
    await writeFile(join(root, ".lando.local.yml"), "user settings");
    await git(root, "add", "-f", ".lando.local.yml");
    expect(await run(gitLocalIgnored(root))).toBe(false);
  },
);

fixture(
  "reports a parent edit without running status in the submodule",
  async ({ root, head, git, run, host }) => {
    const child = join(root, "module");
    await git(root, "clone", "--quiet", "--", root, child);
    await git(root, "update-index", "--add", "--cacheinfo", `160000,${head},module`);
    await git(root, "commit", "--quiet", "-m", "Track module");
    const parentHead = await git(root, "rev-parse", "HEAD");

    // Only the child requires this filter. No command is installed, so recursive status would fail.
    await git(child, "config", "filter.child.required", "true");
    await writeFile(join(child, ".gitattributes"), "tracked.txt filter=child\n");
    await writeFile(join(child, "tracked.txt"), "replaced\n");
    await writeFile(join(root, "tracked.txt"), "edited\n");
    expect(await run(gitHeadInfo(host, root))).toEqual({ head: parentHead, branch: "trunk", dirty: true });
  },
);

fixture(
  "reports gitlink changes but cannot certify submodule contents as clean",
  async ({ root, head, git, run, host }) => {
    const app = join(root, "app");
    const child = join(root, "module");
    await mkdir(app);
    await writeFile(join(app, "first.txt"), "ordinary file\n");
    await git(root, "add", "app");
    await git(root, "update-index", "--add", "--cacheinfo", `160000,${head},module`);
    await git(root, "commit", "--quiet", "-m", "Track module");
    const parentHead = await git(root, "rev-parse", "HEAD");
    await git(root, "clone", "--quiet", "--", root, child);
    const dirty = { head: parentHead, branch: "trunk", dirty: true };
    expect(await run(gitHeadInfo(host, app))).toEqual(dirty);
    await git(root, "add", "module");
    expect(await run(gitHeadInfo(host, app))).toEqual(dirty);

    await git(root, "commit", "--quiet", "-m", "Update module");
    await writeFile(join(child, "untracked"), "local edit\n");
    expect(await run(gitHeadInfo(host, app))).toBeUndefined();
  },
);

fixture(
  "does not report another repository named by project configuration",
  async ({ parent, root, git, run, host }) => {
    const victim = join(parent, "victim");
    await mkdir(victim);
    await git(victim, "init", "--quiet", "--template=", "--initial-branch=other");
    await git(victim, "config", "user.name", "Fixture");
    await git(victim, "config", "user.email", "fixture@example.test");
    await writeFile(join(victim, "victim.txt"), "other\n");
    await git(victim, "add", ".");
    await git(victim, "commit", "--quiet", "-m", "Other repository");
    await git(root, "config", "core.worktree", victim);
    expect(await run(gitHeadInfo(host, root))).toBeUndefined();
  },
);

for (const filter of ["lfs", "crypt"] as const) {
  fixture(
    `reports an untouched ${filter === "lfs" ? "Git LFS" : "custom filter"} checkout clean`,
    async ({ parent, root, git, run, host }) => {
      await git(root, "config", `filter.${filter}.smudge`, await filterCommand(parent, "smudge"));
      await git(root, "config", `filter.${filter}.clean`, await filterCommand(parent, "clean"));
      await git(root, "config", `filter.${filter}.required`, "true");
      await writeFile(join(root, ".gitattributes"), `tracked.txt filter=${filter}\n`);
      await git(root, "add", ".gitattributes");
      await git(root, "commit", "--quiet", "-m", "Select filter");
      const head = await git(root, "rev-parse", "HEAD");
      await rm(join(root, "tracked.txt"));
      await git(root, "checkout", "--", "tracked.txt");
      expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("EXPANDED:original\n");
      const earlier = new Date(Date.now() - 2000);
      await utimes(join(root, "tracked.txt"), earlier, earlier);
      expect(await git(root, "status", "--porcelain")).toBe("");
      expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
    },
  );
}

fixture("reports metadata with a split index", async ({ root, head, git, run, host }) => {
  await git(root, "update-index", "--split-index");
  await git(root, "status", "--porcelain");
  expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
  await writeFile(join(root, "tracked.txt"), "changed\n");
  expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: true });
});

fixture(
  "reports metadata with an fsmonitor extension in the index",
  async ({ root, head, git, run, host }) => {
    await git(root, "update-index", "--fsmonitor");
    await git(root, "status", "--porcelain");
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
    await writeFile(join(root, "tracked.txt"), "changed\n");
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: true });
  },
);

fixture("reports metadata with a sparse index", async ({ root, git, run, host }) => {
  await mkdir(join(root, "dir"));
  await writeFile(join(root, "dir", "inside.txt"), "inside\n");
  await writeFile(join(root, "outside.txt"), "outside\n");
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "Sparse layout");
  await git(root, "sparse-checkout", "init", "--cone", "--sparse-index");
  await git(root, "sparse-checkout", "set", "dir");
  expect(await git(root, "status", "--porcelain")).toBe("");
  const head = await git(root, "rev-parse", "HEAD");
  expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: false });
  await writeFile(join(root, "dir", "inside.txt"), "changed\n");
  expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: true });
});

fixture(
  "reports a same-size edit within the index's own second as dirty",
  async ({ root, head, git, run, host }) => {
    await git(root, "config", "core.trustctime", "false");
    const file = join(root, "tracked.txt");
    const original = await lstat(file, { bigint: true });
    await writeFile(file, "modified\n");
    const seconds = Number(original.mtimeNs) / 1e9;
    await utimes(file, seconds, seconds);
    const past = new Date(Date.now() - 60_000);
    const index = join(root, ".git", "index");
    await utimes(index, past, past);
    expect(await git(root, "status", "--porcelain")).toContain("tracked.txt");
    await utimes(index, past, past);
    expect(await run(gitHeadInfo(host, root))).toEqual({ head, branch: "trunk", dirty: true });
  },
  ["linux", "darwin"],
);

for (const kind of ["index", "sharedindex"] as const) {
  fixture(
    `refuses a redirected ${kind} for inspection and head info`,
    async ({ root, git, host, run }) => {
      if (kind === "sharedindex") {
        await git(root, "update-index", "--split-index");
        await git(root, "status", "--porcelain");
      }
      const gitDir = join(root, ".git");
      const file =
        kind === "index"
          ? join(gitDir, "index")
          : join(gitDir, (await readdir(gitDir)).find((name) => name.startsWith("sharedindex.")) ?? "");
      const victim = `${file}.target`;
      await rename(file, victim);
      await symlink(victim, file, "file");
      const pin = await run(pinGitWorktree(host, root));
      expect(await run(gitHeadInfo(host, root))).toBeUndefined();
      await expect(run(inspectGitWorktree(host, pin))).rejects.toMatchObject({
        reason: "git-redirected",
      });
    },
    ["linux", "darwin"],
  );
}
