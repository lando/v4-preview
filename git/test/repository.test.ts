import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { gitCommonDir, gitWorkTreeAt, readGlobalExcludesConfig } from "../src/repository.ts";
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

test.skipIf(Bun.which("git") === null)(
  "lists global config origins through includes and ignores repository selector env",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-global-config-"));
    try {
      const home = join(root, "home");
      const xdg = join(home, "xdg");
      const includes = join(home, "includes");
      const extra = join(includes, "settings");
      await mkdir(join(xdg, "git"), { recursive: true });
      await mkdir(includes, { recursive: true });
      await writeFile(join(xdg, "git", "config"), `[include]\npath = ${extra.replaceAll("\\", "/")}\n`);
      await writeFile(extra, "[core]\nexcludesFile = ~/custom\n");
      const runner = hostGitRunner({
        ...process.env,
        GIT_DIR: join(root, "other", ".git"),
        GIT_WORK_TREE: join(root, "other"),
        GIT_CEILING_DIRECTORIES: root,
      });

      const discovery = await Effect.runPromise(
        readGlobalExcludesConfig(runner, {
          PATH: process.env.PATH ?? "",
          HOME: home,
          XDG_CONFIG_HOME: xdg,
          GIT_CONFIG_NOSYSTEM: "1",
        }),
      );

      if (discovery.status !== "configured") throw new Error("Expected configured global excludes");
      expect(resolve(discovery.origin)).toBe(extra);
      expect(resolve(discovery.file)).toBe(join(home, "custom"));
      expect(discovery.origins.map((origin) => resolve(origin))).toEqual(
        expect.arrayContaining([extra, join(xdg, "git", "config")]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(Bun.which("git") === null)(
  "detects a work tree without allowing GIT_DIR, GIT_WORK_TREE, or ceiling redirects",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-worktree-"));
    try {
      const repo = join(root, "repo");
      const app = join(repo, "sub");
      const outside = join(root, "outside");
      await mkdir(app, { recursive: true });
      await mkdir(outside);
      const initialized = Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
      expect(initialized.exitCode).toBe(0);
      const runner = hostGitRunner({
        ...process.env,
        GIT_DIR: join(outside, ".git"),
        GIT_WORK_TREE: outside,
        GIT_CEILING_DIRECTORIES: root,
      });
      const environment = {
        PATH: process.env.PATH ?? "",
        HOME: root,
        XDG_CONFIG_HOME: join(root, "xdg"),
        GIT_CONFIG_NOSYSTEM: "1" as const,
      };

      expect(await Effect.runPromise(gitWorkTreeAt(runner, app, environment))).toEqual({
        status: "inside",
        root: await realpath(repo),
      });
      await mkdir(join(repo, ".git", "info"), { recursive: true });
      expect(await Effect.runPromise(gitWorkTreeAt(runner, join(repo, ".git", "info"), environment))).toEqual(
        {
          status: "git-directory",
        },
      );
      expect(await Effect.runPromise(gitWorkTreeAt(runner, outside, environment))).toEqual({
        status: "outside",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
