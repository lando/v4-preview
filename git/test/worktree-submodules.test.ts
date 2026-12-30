import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  gitAddWorktree,
  gitRemoveWorktree,
  requireRemovableWorktree,
  worktreeIncarnation,
} from "../src/worktrees.ts";
import { worktreeFixture } from "./worktree-fixture.ts";

for (const layout of [
  "populated",
  "embedded",
  "gitfile",
  "deinitialized",
  "empty-metadata",
  "uninitialized",
] as const) {
  worktreeFixture(
    `matches native Git removal preflight for a ${layout} submodule`,
    async ({ root, parent, git, run, host }) => {
      const source = join(parent, "source");
      const path = join(parent, "preview");
      const name = "vendor/sub module";
      await git(root, "clone", "--quiet", "--", root, source);
      await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", "--", source, name);
      await git(root, "commit", "--quiet", "-m", "Track local submodule");
      const target = await run(gitAddWorktree(host, { root, path, branch: "preview" }));
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const input = { root, target, reviewed, force: false };
      await run(requireRemovableWorktree(host, input));
      switch (layout) {
        case "populated":
        case "deinitialized":
          await git(path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet");
          if (layout === "deinitialized") await git(path, "submodule", "deinit", "--", name);
          break;
        case "embedded":
          await git(root, "clone", "--quiet", "--", source, join(path, name));
          break;
        case "gitfile":
          await git(
            root,
            "clone",
            "--quiet",
            "--separate-git-dir",
            join(parent, "module.git"),
            "--",
            source,
            join(path, name),
          );
          break;
        case "empty-metadata":
          await mkdir(await git(path, "rev-parse", "--path-format=absolute", "--git-path", "modules"));
          break;
        case "uninitialized":
          break;
      }
      expect(await git(path, "status", "--porcelain", "--ignore-submodules=none")).toBe("");
      expect(await git(root, "rev-parse", "HEAD")).toBe(target.head);
      if (layout === "uninitialized") {
        await run(gitRemoveWorktree(host, input));
      } else {
        await expect(git(root, "worktree", "remove", "--", path)).rejects.toBeInstanceOf(Error);
        await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({
          _tag: "AppWorktreeError",
          path,
          reason: "submodule",
        });
        await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "submodule" });
        expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(true);
        await run(gitRemoveWorktree(host, { ...input, force: true }));
      }
      expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(false);
      expect(await Bun.file(join(root, name, "tracked.txt")).exists()).toBe(true);
    },
  );
}
