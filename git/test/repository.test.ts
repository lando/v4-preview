import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { gitCommonDir } from "../src/repository.ts";
import { hostGitRunner } from "./support.ts";

test.skipIf(Bun.which("git") === null)(
  "uses the linked worktree's own common directory inside a Git hook",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-common-dir-"));
    try {
      const main = join(root, "main");
      const worktree = join(root, "linked");
      const other = join(root, "other");
      const git = async (args: readonly string[]) => {
        const result = await Effect.runPromise(hostGitRunner().run({ cmd: "git", args, cwd: root }));
        if (result.exitCode !== 0) throw new Error(result.stderr);
      };
      await git(["init", "-q", main]);
      await git(["init", "-q", other]);
      await git([
        "-C",
        main,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=",
        "commit",
        "--allow-empty",
        "-qm",
        "worktree",
      ]);
      await git(["-C", main, "worktree", "add", "--detach", "-q", worktree]);
      const app = join(worktree, "app");
      await mkdir(app);
      const runner = hostGitRunner({
        ...process.env,
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_COMMON_DIR: join(other, ".git"),
      });

      const commonDir = await Effect.runPromise(gitCommonDir(runner, app));

      expect(commonDir).toBe(await realpath(join(main, ".git")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
