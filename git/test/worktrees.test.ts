import { expect, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  gitAddWorktree,
  gitRemoveWorktree,
  gitWorktrees,
  requireRemovableWorktree,
  worktreeIncarnation,
} from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

fixture(
  "a Git index refresh preserves the checkout proof but replacing its admin directory does not",
  async ({ parent, root, git, run, host }) => {
    const path = join(parent, "next");
    const tree = await run(gitAddWorktree(host, { root, path, branch: "work" }));
    const proof = worktreeIncarnation(tree, join(root, ".git"));
    const before = await run(proof);
    await git(path, "update-index", "--refresh");
    expect(await run(proof)).toEqual(before);
    const admin = await git(path, "rev-parse", "--absolute-git-dir");
    const old = join(parent, "old-admin");
    await rename(admin, old);
    await mkdir(admin);
    for (const name of await readdir(old)) await rename(join(old, name), join(admin, name));
    expect(await run(proof)).not.toEqual(before);
    await writeFile(join(admin, "gitdir"), `${join(root, ".git")}\n`);
    await expect(run(proof)).rejects.toMatchObject({ reason: "worktree-changed" });
  },
);

fixture(
  "refuses a same-branch replacement after the removal inspection",
  async ({ parent, root, git, run, host }) => {
    const path = join(parent, "reviewed");
    const target = await run(gitAddWorktree(host, { root, path, branch: "feature" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: false };
    await run(requireRemovableWorktree(host, input));
    let replaced = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const result = await originalRename(from, to);
      if (!replaced && basename(String(from)) === basename(path)) {
        replaced = true;
        await git(root, "worktree", "remove", path);
        await git(root, "worktree", "add", path, "feature");
      }
      return result;
    });
    try {
      await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "dirty", path });
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(await git(path, "rev-parse", "HEAD")).toBe(target.head);
  },
);

fixture(
  "creates a clean linked checkout and removes it even when invoked from that checkout",
  async ({ parent, root, head, git, run, host }) => {
    const path = join(parent, "next");
    const target = await run(
      gitAddWorktree(host, { root, path, branch: "work", fromRef: "refs/heads/trunk" }),
    );
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await run(gitWorktrees(path))).toEqual([
      { path: root, head, branch: "trunk", main: true },
      { path, head, branch: "work", main: false },
    ]);
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await run(gitRemoveWorktree(host, { root: path, target, reviewed, force: false }));
    expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(false);
    expect(await git(root, "rev-parse", "refs/heads/work")).toBe(head);
  },
);

fixture(
  "preserves newline and trailing space in Git worktree paths and lock reasons",
  async ({ parent, root, head, git, run }) => {
    const path = join(parent, "checkout\nbranch refs/heads/fake ");
    await git(root, "worktree", "add", "--detach", path);
    await git(root, "worktree", "lock", "--reason", "busy\nprunable", path);
    const supportsNulList =
      Bun.spawnSync(["git", "worktree", "list", "--porcelain", "-z"], { cwd: root }).exitCode === 0;
    if (!supportsNulList) {
      await expect(run(gitWorktrees(root))).rejects.toMatchObject({ reason: "invalid-list" });
      return;
    }
    expect(await run(gitWorktrees(root))).toEqual([
      { path: root, head, branch: "trunk", main: true },
      { path, head, main: false, locked: true },
    ]);
  },
  ["linux", "darwin"],
);

fixture(
  "does not run Git hooks, filesystem monitors, or filters during create or removal",
  async ({ parent, root, git, run, host }) => {
    const path = join(parent, "preview");
    const marker = join(parent, "executed");
    const hook = join(parent, "post-checkout");
    await writeFile(hook, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=example=driver\n");
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Custom attributes");
    await git(root, "config", "core.hooksPath", parent);
    await git(root, "config", "core.fsmonitor", hook);
    await git(root, "config", "filter.example=driver.smudge", `'${hook}'`);
    await git(root, "config", "filter.example=driver.required", "true");
    const config = await readFile(join(root, ".git", "config"));

    const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
    expect(target).toMatchObject({ checkoutFilters: "matched" });
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: false };
    await run(requireRemovableWorktree(host, input));
    await run(gitRemoveWorktree(host, input));
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await readFile(join(root, ".git", "config"))).toEqual(config);
  },
  ["linux", "darwin"],
);

fixture(
  "rejects nonempty, symlinked, Git administrative, and stale destinations",
  async ({ parent, root, git, run, host }) => {
    const occupied = join(parent, "occupied");
    const alias = join(parent, "alias");
    const stale = join(parent, "stale");
    await mkdir(occupied);
    await writeFile(join(occupied, "note"), "preserve me");
    await symlink(occupied, alias, "dir");
    await git(root, "worktree", "add", "--detach", stale);
    await rm(stale, { recursive: true });
    for (const path of [occupied, alias, join(alias, "new"), join(root, ".git", "objects", "new"), stale]) {
      await expect(run(gitAddWorktree(host, { root, path, branch: "unused" }))).rejects.toMatchObject({
        _tag: "AppWorktreeError",
        reason: "invalid-destination",
      });
    }
    expect(await readFile(join(occupied, "note"), "utf8")).toBe("preserve me");
    expect(await git(root, "branch", "--list", "unused")).toBe("");
  },
  ["linux", "darwin"],
);

fixture(
  "opens an existing branch without resetting it and rejects option-like or conflicting refs",
  async ({ parent, root, head, git, run, host }) => {
    const path = join(parent, "branch");
    await git(root, "branch", "existing");
    await git(root, "commit", "--quiet", "--allow-empty", "-m", "Different HEAD");
    for (const [branch, fromRef, reason] of [
      ["--force", undefined, "invalid-branch"],
      ["@{-1}", undefined, "invalid-branch"],
      ["existing", "--all", "invalid-ref"],
      ["existing", "HEAD", "branch-conflict"],
    ] as const) {
      await expect(
        run(gitAddWorktree(host, { root, path, branch, ...(fromRef ? { fromRef } : {}) })),
      ).rejects.toMatchObject({ reason });
    }
    expect(await run(gitAddWorktree(host, { root, path, branch: "existing" }))).toEqual({
      path,
      head,
      branch: "existing",
      main: false,
    });
    expect(await git(root, "rev-parse", "refs/heads/existing")).toBe(head);
  },
);

fixture(
  "refuses Git-stale records and a changed revision even with force",
  async ({ parent, root, git, run, host }) => {
    const path = join(parent, "stale");
    const target = await run(gitAddWorktree(host, { root, path, branch: "stale" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await git(path, "commit", "--quiet", "--allow-empty", "-m", "Changed after review");
    await expect(run(gitRemoveWorktree(host, { root, target, reviewed, force: true }))).rejects.toMatchObject(
      {
        reason: "changed",
      },
    );
    const head = await git(path, "rev-parse", "HEAD");
    await rm(path, { recursive: true });
    await expect(
      run(gitRemoveWorktree(host, { root, target: { ...target, head }, reviewed, force: true })),
    ).rejects.toMatchObject({
      reason: "stale-worktree",
    });
    expect(await run(gitWorktrees(root))).toContainEqual({ ...target, head, prunable: true });
  },
);

fixture(
  "compares an unmerged checkout to main HEAD rather than the caller and rechecks before removal",
  async ({ parent, root, git, run, host }) => {
    const caller = join(parent, "caller");
    const path = join(parent, "target");
    await git(root, "worktree", "add", "-b", "caller", caller);
    await git(caller, "commit", "--quiet", "--allow-empty", "-m", "Not in main");
    const target = await run(gitAddWorktree(host, { root: caller, path, branch: "target" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root: caller, target, reviewed, force: false };
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "unmerged" });
    await git(root, "merge", "--ff-only", target.head);
    await run(requireRemovableWorktree(host, input));
    await writeFile(join(path, "untracked"), "do not lose");
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "dirty" });
    expect(await readFile(join(path, "untracked"), "utf8")).toBe("do not lose");
    await run(gitRemoveWorktree(host, { ...input, force: true }));
    expect(await Bun.file(join(path, "untracked")).exists()).toBe(false);
  },
);

fixture(
  "refuses the main checkout, locked worktrees, and a replaced Git pointer even with force",
  async ({ parent, root, head, git, run, host }) => {
    const path = join(parent, "locked");
    const target = await run(gitAddWorktree(host, { root, path, branch: "locked" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: true };
    await git(root, "worktree", "lock", path);
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "locked" });
    await expect(
      run(gitRemoveWorktree(host, { ...input, target: { path: root, head, branch: "trunk", main: false } })),
    ).rejects.toMatchObject({ reason: "main-checkout" });

    await git(root, "worktree", "unlock", path);
    const pointer = join(path, ".git");
    const original = join(parent, "pointer");
    await rename(pointer, original);
    await symlink(original, pointer, "file");
    expect(await run(gitWorktrees(root))).toContainEqual({ ...target, prunable: true });
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "changed" });
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  },
  ["linux", "darwin"],
);
