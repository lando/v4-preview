import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Effect } from "effect";
import { type LinkedWorktreeFiles, readLinkedWorktree } from "../src/linked-worktree.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const files: LinkedWorktreeFiles = {
  exists: (path) => Effect.sync(() => existsSync(path)),
  stat: (path) => Effect.tryPromise(async () => ({ isFile: (await stat(path)).isFile() })),
  readText: (path) => Effect.tryPromise(() => readFile(path, "utf8")),
};

const read = (directory: string) => Effect.runPromise(readLinkedWorktree(join(directory, ".git"), files));

const gitPath = (path: string) => path.split(sep).join("/");

const withRepository = async (
  body: (fixture: {
    readonly root: string;
    readonly create: (name: string) => Promise<string>;
  }) => Promise<void>,
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-linked-worktree-")));
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        XDG_CONFIG_HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(root, "empty-config"),
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  try {
    const create = async (name: string) => {
      const repo = join(root, name);
      await mkdir(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "one");
      git(repo, "worktree", "add", "-q", "-b", "topic", join(root, `${name}-worktree`));
      return repo;
    };
    await body({ root, create });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("reads the physical paths and backlink of a listed worktree", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const worktree = join(root, "repo-worktree");
    const commonDir = join(repo, ".git");
    const gitDir = join(commonDir, "worktrees", "repo-worktree");

    expect(await read(worktree)).toEqual({
      listed: true,
      root: worktree,
      gitDir,
      commonDir,
      gitPath: gitPath(gitDir),
    });
  }));

test.each([
  ["no separator", ""],
  ["a tab separator", "\t"],
])("rejects a gitfile with %s", (_label, separator) =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const worktree = join(root, "repo-worktree");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    await writeFile(join(worktree, ".git"), `gitdir:${separator}${gitPath(gitDir)}\n`);

    expect(await read(worktree)).toBeNull();
  }),
);

test("preserves a leading space in a relative gitfile path with CRLF", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const worktree = join(root, "repo-worktree");
    await symlink(repo, join(worktree, " repo"), "junction");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    const spelledPath = " repo/.git/worktrees/repo-worktree";
    await writeFile(join(worktree, ".git"), `gitdir: ${spelledPath}\r\n`);

    expect(await read(worktree)).toMatchObject({ listed: true, gitDir, gitPath: spelledPath });
  }));

test("a trailing space in the repository backlink does not name the app gitfile", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const worktree = join(root, "repo-worktree");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    await writeFile(join(gitDir, "gitdir"), `${gitPath(join(worktree, ".git"))} \n`);

    expect(await read(worktree)).toMatchObject({ listed: false });
  }));

test("reads metadata that ends in blank lines, as Git does", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const worktree = join(root, "repo-worktree");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    await writeFile(join(worktree, ".git"), `gitdir: ${gitPath(gitDir)}\n\n`);
    await writeFile(join(gitDir, "commondir"), "../..\r\n\n");

    expect(await read(worktree)).toMatchObject({ listed: true, gitDir });
  }));

test("a commondir with a leading space does not resolve to the common directory", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    await writeFile(join(gitDir, "commondir"), " ../..\n");

    expect(await read(join(root, "repo-worktree"))).toBeNull();
  }));

test("a moved worktree no longer matches the repository's backlink", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const moved = join(root, "moved");
    await rename(join(root, "repo-worktree"), moved);

    expect(await read(moved)).toMatchObject({ listed: false, root: moved, commonDir: join(repo, ".git") });
  }));

test("a gitfile redirected to a different repository's worktree record is not listed there", () =>
  withRepository(async ({ root, create }) => {
    await create("repo");
    const other = await create("other");
    const worktree = join(root, "repo-worktree");
    const foreignGitDir = join(other, ".git", "worktrees", "other-worktree");
    await writeFile(join(worktree, ".git"), `gitdir: ${gitPath(foreignGitDir)}\n`);

    expect(await read(worktree)).toMatchObject({ listed: false, gitDir: foreignGitDir });
  }));

test("a commondir that names a different repository is refused", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const other = await create("other");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    await writeFile(join(gitDir, "commondir"), `${gitPath(relative(gitDir, join(other, ".git")))}\n`);

    expect(await read(join(root, "repo-worktree"))).toBeNull();
  }));

test("a plain repository is not a linked worktree", () =>
  withRepository(async ({ create }) => {
    const repo = await create("repo");

    expect(await read(repo)).toBeNull();
  }));

test("a filesystem refusal prevents physical host lookup of the named metadata", () =>
  withRepository(async ({ root, create }) => {
    const repo = await create("repo");
    const gitFile = join(root, "repo-worktree", ".git");
    const gitDir = join(repo, ".git", "worktrees", "repo-worktree");
    const lookedUp: string[] = [];
    const candidateFiles: LinkedWorktreeFiles = {
      ...files,
      stat: (path) => (path === gitDir ? Effect.fail(new Error("not in the candidate")) : files.stat(path)),
    };

    const worktree = await Effect.runPromise(
      readLinkedWorktree(gitFile, candidateFiles, (path) => {
        lookedUp.push(path);
        return path;
      }),
    );

    expect(worktree).toBeNull();
    expect(lookedUp).toEqual([]);
  }));
