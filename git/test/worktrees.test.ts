import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitHeadInfo } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

fixture(
  "observes checkpoint Git metadata without updating the index",
  async ({ parent, root, head, git, run }) => {
    await git(root, "checkout", "--detach", "HEAD");
    await writeFile(join(root, "tracked.txt"), "modified\n");
    const index = join(root, ".git", "index");
    const indexContents = await readFile(index);
    expect(await run(gitHeadInfo(root))).toEqual({ head, dirty: true });
    expect(await readFile(index)).toEqual(indexContents);
    expect(await run(gitHeadInfo(parent))).toBeUndefined();
  },
);
