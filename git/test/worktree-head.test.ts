import { expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessRunner } from "@lando/sdk/services";
import { gitHeadInfo, gitLocalIgnored } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

// Have the host Git reject the option just as Git before 2.38 would.
const withoutFormat = (runner: ProcessRunner["Service"]): ProcessRunner["Service"] => ({
  ...runner,
  run: (request) =>
    runner.run({
      ...request,
      args: request.args.includes("ls-files")
        ? request.args.map((arg) => (arg.startsWith("--format") ? "--unsupported-format" : arg))
        : request.args,
    }),
});

fixture("keeps clean metadata for mode-like filenames on older Git", async ({ root, git, run }) => {
  const name = process.platform === "win32" ? "160000 file" : "160000 file\t160000 name\n160000 fake";
  await writeFile(join(root, name), "ordinary file\n");
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "-m", "Track ordinary file");
  const head = await git(root, "rev-parse", "HEAD");
  expect(await run(gitHeadInfo(root), withoutFormat)).toEqual({ head, branch: "trunk", dirty: false });
});

fixture("skips status when Git ignores filter overrides", async ({ root, git, run }) => {
  await git(root, "config", "filter.parent.required", "true");
  let attemptedStatus = false;
  const info = await run(gitHeadInfo(root), (runner) => ({
    ...runner,
    run: (request) => {
      if (request.args.includes("status")) attemptedStatus = true;
      return runner.run({ ...request, env: { ...request.env, GIT_CONFIG_COUNT: "0" } });
    },
  }));
  expect(attemptedStatus).toBe(false);
  expect(info).toBeUndefined();
});

fixture(
  "observes checkpoint Git metadata without updating the index and checks the actual ignore rules",
  async ({ parent, root, head, git, run }) => {
    expect(await run(gitHeadInfo(root))).toEqual({ head, branch: "trunk", dirty: false });
    await git(root, "checkout", "--detach", "HEAD");
    await writeFile(join(root, "tracked.txt"), "modified\n");
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "exclude"), ".lando.local.yml\n");
    const index = join(root, ".git", "index");
    const indexContents = await readFile(index);
    expect(await run(gitHeadInfo(root))).toEqual({ head, dirty: true });
    expect(await readFile(index)).toEqual(indexContents);
    expect(await run(gitHeadInfo(parent))).toBeUndefined();
    expect(await run(gitLocalIgnored(root))).toBe(true);
    await writeFile(join(root, ".lando.local.yml"), "user settings");
    await git(root, "add", "-f", ".lando.local.yml");
    expect(await run(gitLocalIgnored(root))).toBe(false);
  },
);

fixture("reports a parent edit without running status in the submodule", async ({ root, head, git, run }) => {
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
  expect(await run(gitHeadInfo(root))).toEqual({ head: parentHead, branch: "trunk", dirty: true });
});

fixture(
  "reports gitlink changes but cannot certify submodule contents as clean",
  async ({ root, head, git, run }) => {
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
    expect(await run(gitHeadInfo(app))).toEqual(dirty);
    await git(root, "add", "module");
    expect(await run(gitHeadInfo(app))).toEqual(dirty);

    await git(root, "commit", "--quiet", "-m", "Update module");
    await writeFile(join(child, "untracked"), "local edit\n");
    expect(await run(gitHeadInfo(app))).toBeUndefined();
    expect(await run(gitHeadInfo(app), withoutFormat)).toBeUndefined();
  },
);
