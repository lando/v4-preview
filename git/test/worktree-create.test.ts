import { expect, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, exists, lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ProcessExecError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Fiber } from "effect";

import { hiddenFolderFor, hiddenFolderPath, removalFolderFor } from "../src/placement.ts";
import { gitAddWorktree } from "../src/worktrees.ts";
import { worktreeFixture as fixture } from "./worktree-fixture.ts";

setDefaultTimeout(30_000);

const gitPath = (path: string) => path.split(sep).join("/");

const buildFolderFor = (path: string, gitRoot: string) =>
  hiddenFolderFor(path, [gitRoot, path], join(gitRoot, ".git"));

const misleadingListing =
  (target: number, other: string, otherGitDir: string) =>
  (runner: ProcessRunner["Service"]): ProcessRunner["Service"] => {
    let commonRequests = 0;
    let stale = -1;
    return {
      ...runner,
      run: (request) => {
        if (request.args.includes("--git-common-dir")) {
          commonRequests++;
          if (commonRequests === target) {
            stale = target;
            return Effect.gen(function* () {
              const result = yield* runner.run(request);
              return { ...result, stdout: `${otherGitDir}\n` };
            });
          }
        }
        if (stale === target && request.args.includes("worktree") && request.args.includes("list")) {
          return Effect.gen(function* () {
            const result = yield* runner.run({ ...request, cwd: other });
            stale = -1;
            return result;
          });
        }
        return runner.run(request);
      },
    };
  };

fixture("creates a worktree through its own registration", async ({ parent, root, head, git, host, run }) => {
  const path = join(parent, "next");
  const target = await run(gitAddWorktree(host, { root, path, branch: "next" }));
  expect(target).toEqual({ path, head, branch: "next", main: false });
  expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  expect(await git(root, "worktree", "list", "--porcelain")).toContain(`worktree ${gitPath(path)}`);
  expect(await git(path, "status", "--porcelain")).toBe("");
  expect(await git(root, "reflog", "show", "refs/heads/next")).toContain("branch: Created from HEAD");
});

for (const objectFormat of ["sha1", "sha256"] as const) {
  for (const refFormat of ["files", "reftable"] as const) {
    fixture(
      `real Git accepts a ${refFormat}/${objectFormat} worktree`,
      async ({ parent, host, run, git }) => {
        const probe = Bun.spawnSync([
          "git",
          "init",
          "--quiet",
          "--bare",
          "--ref-format=reftable",
          join(parent, "probe"),
        ]);
        if (refFormat === "reftable" && probe.exitCode !== 0) return;
        const repo = join(parent, `repo-${refFormat}-${objectFormat}`);
        await mkdir(repo);
        await git(
          repo,
          "init",
          "--quiet",
          "--initial-branch=main",
          ...(refFormat === "reftable" ? [`--ref-format=${refFormat}`] : []),
          `--object-format=${objectFormat}`,
          "--template=",
        );
        await git(repo, "config", "user.name", "Fixture");
        await git(repo, "config", "user.email", "fixture@example.test");
        await writeFile(join(repo, "tracked.txt"), "original\n");
        await git(repo, "add", ".");
        await git(repo, "commit", "--quiet", "-m", "Initial commit");
        const head = await git(repo, "rev-parse", "HEAD");
        const path = join(parent, `linked-${refFormat}-${objectFormat}`);
        const target = await run(gitAddWorktree(host, { root: repo, path, branch: "feature" }));
        expect(target.head).toBe(head);
        expect(await git(repo, "reflog", "show", "refs/heads/feature")).toContain(
          "branch: Created from HEAD",
        );
        expect(await git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${gitPath(path)}`);
        expect(await git(path, "status", "--porcelain")).toBe("");
        expect(await git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/feature");
        await writeFile(join(path, "tracked.txt"), "changed\n");
        await git(path, "add", "tracked.txt");
        await git(path, "commit", "--quiet", "-m", "Change");
        await git(repo, "fsck", "--no-progress");
        expect(await git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
        await git(repo, "worktree", "remove", "--", path);
        expect(await exists(path)).toBe(false);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(gitPath(path));
      },
      false,
    );
  }
}

fixture(
  "copies a filtered worktree config and supports a bare main repository from a linked caller",
  async ({ parent, root, head, git, host, run }) => {
    await git(root, "config", "core.repositoryformatversion", "1");
    await git(root, "config", "extensions.worktreeConfig", "true");
    await writeFile(
      join(root, ".git", "config.worktree"),
      "[custom]\n\tkey = kept\n[core]\n\tbare = false\n",
    );
    await git(root, "config", "--file", join(root, ".git", "config.worktree"), "core.worktree", root);
    const configured = join(parent, "configured");
    await run(gitAddWorktree(host, { root, path: configured, branch: "configured" }));
    const copied = await readFile(join(root, ".git", "worktrees", "configured", "config.worktree"), "utf8");
    expect(copied).toContain("key = kept");
    expect(copied).not.toContain("worktree");
    expect(copied).not.toContain("bare");
    expect(await git(configured, "config", "custom.key")).toBe("kept");

    const bare = join(parent, "bare.git");
    const linked = join(parent, "linked-bare");
    await git(parent, "clone", "--bare", "--quiet", root, bare);
    await git(bare, "worktree", "add", "--quiet", "-b", "existing", linked, "HEAD");
    const other = join(parent, "other-bare");
    const created = await run(gitAddWorktree(host, { root: linked, path: other, branch: "other" }));
    expect(created.head).toBe(head);
    expect(await readFile(join(other, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await git(bare, "worktree", "list", "--porcelain")).toContain(`worktree ${gitPath(other)}`);
  },
);

fixture(
  "refuses a shared clone with the repository's own remediation",
  async ({ parent, root, head, git, host, run }) => {
    const borrowed = join(parent, "borrowed");
    await git(parent, "clone", "--shared", "--quiet", root, borrowed);
    const path = join(parent, "from-borrowed");
    await expect(
      run(gitAddWorktree(host, { root: borrowed, path, branch: "borrowed" })),
    ).rejects.toMatchObject({
      _tag: "AppWorktreeError",
      reason: "unsupported-layout",
      message: "The repository borrows objects from another repository.",
      remediation: expect.stringMatching(/git repack -a -d.*git worktree add.*--adopt/u),
    });
    expect(await exists(path)).toBe(false);
    expect(await git(borrowed, "branch", "--list", "borrowed")).toBe("");
    expect(head).toBe(await git(root, "rev-parse", "HEAD"));
  },
);

fixture(
  "suggests adoption when the source is a submodule or separate-git-dir checkout",
  async ({ parent, root, git, host, run }) => {
    const source = join(parent, "source");
    const name = "vendor/sub";
    await git(root, "clone", "--quiet", "--", root, source);
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", "--", source, name);
    await git(root, "commit", "--quiet", "-m", "Track local submodule");
    const submodule = join(root, name);
    for (const [label, sourceRoot] of [
      ["submodule", submodule],
      [
        "separate",
        await (async () => {
          const repo = join(parent, "separate");
          const gitDir = join(parent, "separate.git");
          await mkdir(repo);
          await git(
            parent,
            "init",
            "--quiet",
            "--template=",
            "--initial-branch=main",
            `--separate-git-dir=${gitDir}`,
            repo,
          );
          await git(repo, "config", "user.name", "Fixture");
          await git(repo, "config", "user.email", "fixture@example.test");
          await writeFile(join(repo, "tracked.txt"), "original\n");
          await git(repo, "add", "tracked.txt");
          await git(repo, "commit", "--quiet", "-m", "Initial");
          return repo;
        })(),
      ],
    ] as const) {
      const path = join(parent, `from-${label}`);
      await expect(
        run(gitAddWorktree(host, { root: sourceRoot, path, branch: `from-${label}` })),
      ).rejects.toMatchObject({
        _tag: "AppWorktreeError",
        reason: "git-redirected",
        message: expect.stringContaining("does not lead to a trusted repository"),
        remediation: expect.stringMatching(/git worktree add.*--adopt/u),
      });
      expect(await exists(path)).toBe(false);
      expect(await git(sourceRoot, "branch", "--list", `from-${label}`)).toBe("");
    }
  },
);

fixture(
  "creates missing parent folders and removes only the folders it created on failure",
  async ({ parent, root, git, host, run }) => {
    const nested = join(parent, "nested", "deep", "next");
    await run(gitAddWorktree(host, { root, path: nested, branch: "nested" }));
    expect(await readFile(join(nested, "tracked.txt"), "utf8")).toBe("original\n");

    const failedPath = join(parent, "rollback-parents", "a", "b", "next");
    const exit = await run(
      Effect.exit(gitAddWorktree(host, { root, path: failedPath, branch: "parents" })),
      (runner) => ({
        ...runner,
        run: (request) =>
          request.args.includes("read-tree")
            ? Effect.fail(
                new ProcessExecError({
                  cmd: "git",
                  message: "injected checkout failure",
                  remediation: "fixture",
                }),
              )
            : runner.run(request),
      }),
    );
    expect(exit._tag).toBe("Failure");
    expect(await exists(join(parent, "rollback-parents"))).toBe(false);
    expect(await git(root, "branch", "--list", "parents")).toBe("");
  },
);

fixture(
  "opens a destination parent another process creates at the same moment",
  async ({ parent, root, host, run }) => {
    const path = join(parent, "created-together", "next");
    let raced = false;
    const originalMkdir = fs.mkdir;
    const spy = spyOn(fs, "mkdir").mockImplementation(((...args: Parameters<typeof fs.mkdir>) => {
      const [target, options] = args;
      if (!raced && basename(String(target)) === "created-together") {
        raced = true;
        return (async () => {
          await originalMkdir(join(parent, "created-together"), options);
          throw Object.assign(new Error("folder exists"), { code: "EEXIST" });
        })();
      }
      return originalMkdir(target, options);
    }) as typeof fs.mkdir);
    try {
      await run(gitAddWorktree(host, { root, path, branch: "created-together" }));
      expect(raced).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  },
);

fixture(
  "creates the worktree record through handles when .git/worktrees is swapped",
  async ({ parent, root, git, host, run }) => {
    if (process.platform !== "linux") return;
    await git(root, "worktree", "add", "--quiet", "-b", "seed", join(parent, "seed"));
    const worktrees = join(root, ".git", "worktrees");
    const moved = join(root, ".git", "worktrees-old");
    const outside = join(parent, "outside-worktrees");
    await mkdir(outside);
    const path = join(parent, "swapped-admin");
    const id = basename(path);
    let swapped = false;
    const originalMkdir = fs.mkdir;
    const spy = spyOn(fs, "mkdir").mockImplementation(((...args: Parameters<typeof fs.mkdir>) => {
      const [target, options] = args;
      if (!swapped && basename(String(target)) === id) {
        swapped = true;
        return (async () => {
          await rename(worktrees, moved);
          await symlink(outside, worktrees, "dir");
          try {
            return await originalMkdir(target, options);
          } finally {
            await fs.unlink(worktrees);
            await rename(moved, worktrees);
          }
        })();
      }
      return originalMkdir(target, options);
    }) as typeof fs.mkdir);
    try {
      await run(gitAddWorktree(host, { root, path, branch: "swapped-admin" }));
      expect(swapped).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await readdir(outside)).toEqual([]);
  },
  true,
);

fixture(
  "keeps a file another program placed in an existing empty destination",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "occupied");
    await mkdir(path);
    const foreign = join(path, "tracked.txt");
    const exit = await run(
      Effect.exit(gitAddWorktree(host, { root, path, branch: "occupied" })),
      (runner) => ({
        ...runner,
        run: (request) => {
          if (!request.args.includes("read-tree")) return runner.run(request);
          return Effect.gen(function* () {
            yield* Effect.promise(() => writeFile(foreign, "foreign\n"));
            return yield* runner.run(request);
          });
        },
      }),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "invalid-destination",
    });
    expect(await readFile(foreign, "utf8")).toBe("foreign\n");
    expect(await exists(buildFolderFor(path, root))).toBe(false);
    expect(await git(root, "branch", "--list", "occupied")).toBe("");
    expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
  },
);

fixture("copies the caller worktree's config.worktree", async ({ parent, root, git, host, run }) => {
  await git(root, "config", "core.repositoryformatversion", "1");
  await git(root, "config", "extensions.worktreeConfig", "true");
  await writeFile(join(root, ".git", "config.worktree"), "[custom]\n\twhich = main\n");
  const caller = join(parent, "caller");
  await git(root, "worktree", "add", "--quiet", "-b", "caller", caller);
  const callerAdmin = await git(caller, "rev-parse", "--absolute-git-dir");
  await writeFile(
    join(callerAdmin, "config.worktree"),
    "[custom]\n\twhich = caller\n[core]\n\tbare = false\n",
  );
  await git(root, "config", "--file", join(callerAdmin, "config.worktree"), "core.worktree", caller);
  const path = join(parent, "from-caller");
  await run(gitAddWorktree(host, { root: caller, path, branch: "from-caller" }));
  const copied = await readFile(join(root, ".git", "worktrees", "from-caller", "config.worktree"), "utf8");
  expect(copied).toContain("which = caller");
  expect(copied).not.toContain("which = main");
  expect(copied).not.toContain("worktree");
  expect(copied).not.toContain("bare");
});

fixture(
  "locks a half-written registration so Git prune leaves it alone",
  async ({ parent, root, git, host, run }) => {
    await git(root, "config", "core.repositoryformatversion", "1");
    await git(root, "config", "extensions.worktreeConfig", "true");
    await writeFile(join(root, ".git", "config.worktree"), "[custom]\n\tvalue = kept\n");
    let observed = false;
    const path = join(parent, "locked-during");
    await run(gitAddWorktree(host, { root, path, branch: "locked-during" }), (runner) => ({
      ...runner,
      run: (request) => {
        if (
          observed ||
          !request.args.includes("--file") ||
          !request.args.some((arg) => arg.endsWith("config.worktree"))
        )
          return runner.run(request);
        return Effect.gen(function* () {
          observed = true;
          expect(request.args.some((arg) => arg.includes(join(root, ".git", "worktrees")))).toBe(false);
          const worktrees = join(root, ".git", "worktrees");
          const entries = yield* Effect.promise(() => readdir(worktrees));
          const admin = entries.find((entry) => entry.startsWith("locked-during"));
          expect(admin).toBeDefined();
          const lockedPath = join(worktrees, admin ?? "", "locked");
          expect(yield* Effect.promise(() => readFile(lockedPath, "utf8"))).toBe("initializing");
          const pruned = Bun.spawnSync(["git", "-C", root, "worktree", "prune"]);
          expect(pruned.exitCode).toBe(0);
          expect(yield* Effect.promise(() => exists(lockedPath))).toBe(true);
          return yield* runner.run(request);
        });
      },
    }));
    expect(observed).toBe(true);
    expect(await exists(join(path, "tracked.txt"))).toBe(true);
    const admins = await readdir(join(root, ".git", "worktrees"));
    for (const admin of admins)
      expect(await exists(join(root, ".git", "worktrees", admin, "locked"))).toBe(false);
    expect(await git(path, "status", "--porcelain")).toBe("");
  },
);

fixture(
  "discards hard-kill leftovers and retries past an unlisted locked record",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "retry");
    const hidden = buildFolderFor(path, root);
    await mkdir(hidden);
    await writeFile(join(hidden, "partial"), "leftover\n");
    const admin = join(root, ".git", "worktrees", "retry");
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, "locked"), "initializing");
    await git(root, "branch", "retry");
    const target = await run(gitAddWorktree(host, { root, path, branch: "retry" }));
    expect(target.head).toBe(await git(root, "rev-parse", "HEAD"));
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await exists(hidden)).toBe(false);
    expect(await git(path, "status", "--porcelain")).toBe("");
  },
);

fixture(
  "leaves another repository's build folder for the same path alone",
  async ({ parent, root, host, run }) => {
    const path = join(parent, "shared-destination");
    const otherRoot = join(parent, "other-repository");
    const otherHidden = buildFolderFor(path, otherRoot);
    await mkdir(otherHidden, { recursive: true });
    await writeFile(join(otherHidden, "notes.txt"), "keep these notes\n");
    await run(gitAddWorktree(host, { root, path, branch: "shared-destination" }));
    expect(await readFile(join(otherHidden, "notes.txt"), "utf8")).toBe("keep these notes\n");
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  },
);

fixture("never touches a folder at the removal name when creating", async ({ parent, root, host, run }) => {
  const path = join(parent, "removal-name");
  const removal = removalFolderFor(path, [root, path], join(root, ".git"));
  await mkdir(removal);
  await writeFile(join(removal, "preserved.txt"), "preserved\n");
  await run(gitAddWorktree(host, { root, path, branch: "removal-name" }));
  expect(await readFile(join(removal, "preserved.txt"), "utf8")).toBe("preserved\n");
});

fixture(
  "refuses a link at the worktree's build folder without touching its target",
  async ({ parent, root, host, run }) => {
    const path = join(parent, "linked-build");
    const hidden = buildFolderFor(path, root);
    const victim = join(parent, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "notes.txt"), "keep these notes\n");
    await symlink(victim, hidden, "dir");
    const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "linked-build" })));
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "invalid-destination",
    });
    expect(await readFile(join(victim, "notes.txt"), "utf8")).toBe("keep these notes\n");
    expect(await exists(path)).toBe(false);
  },
  true,
);

fixture(
  "keeps a removal folder's files when creating another worktree at the same path",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "reuse");
    await run(gitAddWorktree(host, { root, path, branch: "reuse" }));
    const hidden = removalFolderFor(path, [root, path], join(root, ".git"));
    await fs.rename(path, hidden);
    await git(root, "worktree", "prune");
    await writeFile(join(hidden, "preserved.txt"), "preserved\n");
    await run(gitAddWorktree(host, { root, path, branch: "reused" }));
    expect(await readFile(join(hidden, "preserved.txt"), "utf8")).toBe("preserved\n");
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  },
);

fixture(
  "keeps the index stat cache valid across the move into place",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "moved-index");
    await run(gitAddWorktree(host, { root, path, branch: "moved-index" }));
    const admin = await git(path, "rev-parse", "--absolute-git-dir");
    const before = await readFile(join(admin, "index"));
    expect(await git(path, "status", "--porcelain")).toBe("");
    expect(await readFile(join(admin, "index"))).toEqual(before);
  },
);

fixture(
  "restores an existing empty destination when the move fails",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "empty-destination");
    await mkdir(path);
    const originalRename = fs.rename;
    const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to) === path || basename(String(to)) === basename(path))
        throw Object.assign(new Error("simulated move failure"), { code: "EIO" });
      return originalRename(from, to);
    });
    try {
      const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "empty-destination" })));
      expect(exit._tag).toBe("Failure");
    } finally {
      renameSpy.mockRestore();
    }
    expect(await exists(path)).toBe(true);
    expect(await readdir(path)).toEqual([]);
    expect(await exists(buildFolderFor(path, root))).toBe(false);
    expect(await git(root, "branch", "--list", "empty-destination")).toBe("");
    expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
  },
);

fixture(
  "branch creation is atomic and a losing race leaves the winner and no checkout",
  async ({ parent, root, head, git, host, run }) => {
    const path = join(parent, "race");
    const branchCommit = await (async () => {
      await writeFile(join(root, "other.txt"), "other\n");
      await git(root, "add", "other.txt");
      await git(root, "commit", "--quiet", "-m", "Other");
      const commit = await git(root, "rev-parse", "HEAD");
      await git(root, "reset", "--quiet", "--hard", head);
      return commit;
    })();
    const failed = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "race" })), (runner) => ({
      ...runner,
      run: (request) => {
        if (
          request.args.includes("update-ref") &&
          request.args.some((arg) => arg.includes("refs/heads/race"))
        )
          return Effect.gen(function* () {
            yield* Effect.promise(() => git(root, "update-ref", "refs/heads/race", branchCommit));
            return yield* runner.run(request);
          });
        return runner.run(request);
      },
    }));
    expect(failed._tag).toBe("Failure");
    expect(await git(root, "rev-parse", "refs/heads/race")).toBe(branchCommit);
    expect(await exists(path)).toBe(false);
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(gitPath(path));
  },
);

fixture(
  "refuses a branch checked out in or being rebased in another worktree",
  async ({ parent, root, git, host, run }) => {
    const first = join(parent, "first");
    await git(root, "worktree", "add", "--quiet", "-b", "taken", first);
    await expect(
      run(gitAddWorktree(host, { root, path: join(parent, "second"), branch: "taken" })),
    ).rejects.toMatchObject({
      _tag: "AppWorktreeError",
      reason: "branch-in-use",
    });
    expect(await exists(join(parent, "second"))).toBe(false);

    const rebasing = join(parent, "rebasing");
    await git(root, "worktree", "add", "--quiet", "-b", "fast-forward", rebasing);
    await writeFile(join(rebasing, "tracked.txt"), "branch\n");
    await git(rebasing, "add", "tracked.txt");
    await git(rebasing, "commit", "--quiet", "-m", "branch");
    await writeFile(join(root, "tracked.txt"), "main\n");
    await git(root, "add", "tracked.txt");
    await git(root, "commit", "--quiet", "-m", "main");
    await expect(git(rebasing, "rebase", "trunk")).rejects.toBeInstanceOf(Error);
    await expect(
      run(gitAddWorktree(host, { root, path: join(parent, "third"), branch: "fast-forward" })),
    ).rejects.toMatchObject({ _tag: "AppWorktreeError", reason: "branch-in-use" });
    await git(rebasing, "rebase", "--abort");
  },
);

fixture(
  "rolls back the branch, folder, and registration when checkout or registration fails",
  async ({ parent, root, git, host, run }) => {
    for (const failure of ["read-tree", "registration"] as const) {
      const path = join(parent, `rollback-${failure}`);
      const branch = `rollback-${failure}`;
      if (failure === "registration") {
        await git(root, "config", "extensions.worktreeConfig", "true");
        await writeFile(join(root, ".git", "config.worktree"), "[custom]\n\tvalue = kept\n");
      }
      const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch })), (runner) => ({
        ...runner,
        run: (request) => {
          if (failure === "read-tree" && request.args.includes("read-tree"))
            return Effect.fail(
              new ProcessExecError({
                cmd: "git",
                message: "injected checkout failure",
                remediation: "fixture",
              }),
            );
          if (
            failure === "registration" &&
            request.args.includes("--file") &&
            request.args.some((arg) => arg.endsWith("config.worktree"))
          )
            return Effect.fail(
              new ProcessExecError({
                cmd: "git",
                message: "injected registration failure",
                remediation: "fixture",
              }),
            );
          return runner.run(request);
        },
      }));
      expect(exit._tag).toBe("Failure");
      expect(await exists(path)).toBe(false);
      expect(await git(root, "branch", "--list", branch)).toBe("");
      expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(gitPath(path));
      expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
    }
  },
);

fixture(
  "leaves an existing empty destination empty when creation fails early",
  async ({ parent, root, git, host, run }) => {
    const existing = join(parent, "existing-empty");
    await mkdir(existing);
    const exit = await run(
      Effect.exit(gitAddWorktree(host, { root, path: existing, branch: "empty-dest" })),
      (runner) => ({
        ...runner,
        run: (request) =>
          request.args.includes("read-tree")
            ? Effect.fail(
                new ProcessExecError({
                  cmd: "git",
                  message: "injected checkout failure",
                  remediation: "fixture",
                }),
              )
            : runner.run(request),
      }),
    );
    expect(exit._tag).toBe("Failure");
    expect(await exists(existing)).toBe(true);
    expect(await readdir(existing)).toEqual([]);
    expect(await git(root, "branch", "--list", "empty-dest")).toBe("");
  },
);

fixture(
  "removes only the folder it created when creation is cancelled",
  async ({ parent, root, git, host, run }) => {
    const created = join(parent, "created-cancelled");
    let interrupted = false;
    const cancel = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          gitAddWorktree(host, { root, path: created, branch: "cancelled" }),
        );
        while (!interrupted) yield* Effect.sleep("2 millis");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
      (runner) => ({
        ...runner,
        run: (request) => {
          if (request.args.includes("read-tree")) {
            interrupted = true;
            return Effect.never;
          }
          return runner.run(request);
        },
      }),
    );
    expect(interrupted).toBe(true);
    expect(cancel._tag).toBe("Failure");
    expect(await exists(created)).toBe(false);
    expect(await git(root, "branch", "--list", "cancelled")).toBe("");
    expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
  },
);

fixture(
  "rolls back a branch written before cancellation and a registration cancelled while writing",
  async ({ parent, root, git, host, run }) => {
    let branchStarted = false;
    const racePath = join(parent, "branch-cancelled");
    const branchExit = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          gitAddWorktree(host, { root, path: racePath, branch: "branch-cancelled" }),
        );
        while (!branchStarted) yield* Effect.sleep("2 millis");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
      (runner) => ({
        ...runner,
        run: (request) => {
          if (
            !branchStarted &&
            request.args.includes("update-ref") &&
            request.args.some((arg) => arg.includes("refs/heads/branch-cancelled"))
          ) {
            branchStarted = true;
            return Effect.gen(function* () {
              yield* runner.run(request);
              return yield* Effect.never;
            });
          }
          return runner.run(request);
        },
      }),
    );
    expect(branchExit._tag).toBe("Failure");
    expect(await git(root, "branch", "--list", "branch-cancelled")).toBe("");
    expect(await exists(racePath)).toBe(false);

    await git(root, "config", "extensions.worktreeConfig", "true");
    await writeFile(join(root, ".git", "config.worktree"), "[custom]\n\tvalue = kept\n");
    let registrationStarted = false;
    const registrationPath = join(parent, "registration-cancelled");
    const registrationExit = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          gitAddWorktree(host, { root, path: registrationPath, branch: "registration-cancelled" }),
        );
        while (!registrationStarted) yield* Effect.sleep("2 millis");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
      (runner) => ({
        ...runner,
        run: (request) => {
          if (
            !registrationStarted &&
            request.args.includes("--file") &&
            request.args.some((arg) => arg.endsWith("config.worktree"))
          ) {
            registrationStarted = true;
            return Effect.never;
          }
          return runner.run(request);
        },
      }),
    );
    expect(registrationExit._tag).toBe("Failure");
    expect(await git(root, "branch", "--list", "registration-cancelled")).toBe("");
    expect(await exists(registrationPath)).toBe(false);
    expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
  },
);

for (const targetListing of [1, 2] as const) {
  fixture(
    `refuses the ${targetListing === 1 ? "first" : "second"} listed repository when its common directory is not pinned`,
    async ({ parent, root, git, host, run }) => {
      const other = join(parent, "other");
      await mkdir(other);
      await git(other, "init", "--quiet", "--template=", "--initial-branch=main");
      await git(other, "config", "user.name", "Fixture");
      await git(other, "config", "user.email", "fixture@example.test");
      await writeFile(join(other, "tracked.txt"), "other\n");
      await git(other, "add", ".");
      await git(other, "commit", "--quiet", "-m", "Other");
      const path = join(parent, "next");
      const exit = await run(
        Effect.exit(gitAddWorktree(host, { root, path, branch: "next" })),
        misleadingListing(targetListing, other, join(other, ".git")),
      );
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "changed",
      });
      expect(await exists(join(other, ".git", "worktrees"))).toBe(false);
      expect(await exists(join(root, ".git", "worktrees"))).toBe(false);
      expect(await exists(path)).toBe(false);
      expect(await exists(buildFolderFor(path, root))).toBe(false);
      expect(await git(root, "branch", "--list", "next")).toBe("");
    },
  );
}

fixture(
  "creates a full checkout for a sparse caller",
  async ({ parent, root, git, gitResult, host, run }) => {
    await mkdir(join(root, "dir"));
    await writeFile(join(root, "dir", "inside.txt"), "inside\n");
    await writeFile(join(root, "outside.txt"), "outside\n");
    await git(root, "add", ".");
    await git(root, "commit", "--quiet", "-m", "Sparse layout");
    await git(root, "sparse-checkout", "init", "--cone", "--sparse-index");
    await git(root, "sparse-checkout", "set", "dir");
    const path = join(parent, "full-checkout");
    await run(gitAddWorktree(host, { root, path, branch: "full-checkout" }));
    expect(await readFile(join(path, "dir", "inside.txt"), "utf8")).toBe("inside\n");
    expect(await readFile(join(path, "outside.txt"), "utf8")).toBe("outside\n");
    expect(await git(path, "status", "--porcelain")).toBe("");
    const copied = await readFile(
      join(root, ".git", "worktrees", "full-checkout", "config.worktree"),
      "utf8",
    );
    expect(copied.toLowerCase()).not.toContain("sparse");
    const listed = await gitResult(path, "sparse-checkout", "list");
    expect(listed.stderr).toMatch(/not sparse/u);
    expect(listed.stdout).toBe("");
    await git(path, "switch", "--quiet", "-c", "other-branch");
    expect(await exists(join(path, "dir", "inside.txt"))).toBe(true);
    expect(await exists(join(path, "outside.txt"))).toBe(true);
    expect(await git(path, "status", "--porcelain")).toBe("");
  },
);

fixture(
  "reports an incomplete partial clone when the checkout cannot read every file",
  async ({ parent, root, git, host, run }) => {
    await git(root, "config", "uploadpack.allowFilter", "true");
    const partial = join(parent, "partial");
    await git(
      parent,
      "clone",
      "--quiet",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(root).href,
      partial,
    );
    const head = await git(partial, "rev-parse", "HEAD");
    const path = join(parent, "from-partial");
    await expect(
      run(gitAddWorktree(host, { root: partial, path, branch: "partial", fromRef: head })),
    ).rejects.toMatchObject({
      _tag: "AppWorktreeError",
      reason: "incomplete-history",
      message: "The project is a partial clone, so it does not hold every file of its history.",
      remediation: expect.stringContaining("git fetch --refetch --no-filter"),
    });
    expect(await exists(path)).toBe(false);
    expect(await exists(buildFolderFor(path, partial))).toBe(false);
    expect(await git(partial, "branch", "--list", "partial")).toBe("");
    expect(await exists(join(partial, ".git", "worktrees"))).toBe(false);
  },
);

for (const field of ["directory", "commondir", "index", "config.worktree"] as const) {
  fixture(
    `keeps registration metadata inside the claimed worktree directory (${field})`,
    async ({ parent, root, git, host, run }) => {
      const adminDir = join(root, ".git", "worktrees", "guarded");
      const movedAdmin = join(parent, "moved-admin");
      const victimDir = join(parent, "victim-dir");
      const victimFile = join(parent, "victim-file");
      await mkdir(victimDir);
      await writeFile(join(victimDir, "commondir"), "directory keeps its contents\n");
      await writeFile(victimFile, "file keeps its contents\n");
      if (field === "config.worktree") {
        await git(root, "config", "core.repositoryformatversion", "1");
        await git(root, "config", "extensions.worktreeConfig", "true");
        await writeFile(join(root, ".git", "config.worktree"), "[custom]\n\tvalue = kept\n");
      }
      let swapped = false;
      const originalWriteFile = fs.writeFile;
      const spy = spyOn(fs, "writeFile").mockImplementation(((...args: Parameters<typeof fs.writeFile>) => {
        const [file, data, options] = args;
        if (!swapped && basename(String(file)) === "commondir") {
          swapped = true;
          return (async () => {
            if (field === "directory") {
              await rename(adminDir, movedAdmin);
              await symlink(victimDir, adminDir, "dir");
            } else {
              await symlink(victimFile, join(adminDir, field), "file");
            }
            await originalWriteFile(file, data, options);
            return undefined;
          })();
        }
        return originalWriteFile(file, data, options);
      }) as typeof fs.writeFile);
      try {
        const exit = await run(
          Effect.exit(gitAddWorktree(host, { root, path: join(parent, "guarded"), branch: "guarded" })),
        );
        expect(exit._tag).toBe("Failure");
      } finally {
        spy.mockRestore();
      }
      expect(await readFile(join(victimDir, "commondir"), "utf8")).toBe("directory keeps its contents\n");
      expect(await readdir(victimDir)).toEqual(["commondir"]);
      expect(await readFile(victimFile, "utf8")).toBe("file keeps its contents\n");
    },
    true,
  );
}

fixture(
  "leaves a replaced worktree registration directory alone when creation fails",
  async ({ parent, root, git, host, run }) => {
    const adminDir = join(root, ".git", "worktrees", "guarded");
    const movedAdmin = join(parent, "moved-admin");
    let swapped = false;
    const originalWriteFile = fs.writeFile;
    const spy = spyOn(fs, "writeFile").mockImplementation(((...args: Parameters<typeof fs.writeFile>) => {
      const [file, data, options] = args;
      if (!swapped && basename(String(file)) === "commondir") {
        swapped = true;
        return (async () => {
          await rename(adminDir, movedAdmin);
          await mkdir(adminDir);
          await writeFile(join(adminDir, "keep.txt"), "replacement keeps its contents\n");
          await originalWriteFile(file, data, options);
          return undefined;
        })();
      }
      if (swapped && basename(String(file)) === "HEAD")
        return Promise.reject(new Error("injected write failure"));
      return originalWriteFile(file, data, options);
    }) as typeof fs.writeFile);
    try {
      const exit = await run(
        Effect.exit(gitAddWorktree(host, { root, path: join(parent, "guarded"), branch: "guarded" })),
      );
      expect(exit._tag).toBe("Failure");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(adminDir, "keep.txt"), "utf8")).toBe("replacement keeps its contents\n");
    expect(await exists(join(adminDir, "HEAD"))).toBe(false);
    expect(await git(root, "branch", "--list", "guarded")).toBe("");
  },
);

fixture(
  "builds a worktree inside a checkout without using its writable build folder",
  async ({ parent, root, host, run }) => {
    const path = join(root, "nested", "next");
    const oldHidden = hiddenFolderPath(path, path);
    const movedHidden = join(parent, "moved-hidden");
    const victim = join(parent, "victim");
    await mkdir(victim);
    let swapped = false;
    const target = await run(gitAddWorktree(host, { root, path, branch: "inside-checkout" }), (runner) => ({
      ...runner,
      run: (request) => {
        if (swapped || !request.args.includes("read-tree")) return runner.run(request);
        swapped = true;
        return Effect.gen(function* () {
          const info = yield* Effect.promise(() => fs.lstat(oldHidden).catch(() => undefined));
          if (info?.isDirectory()) {
            yield* Effect.promise(async () => {
              await rename(oldHidden, movedHidden);
              await symlink(victim, oldHidden, "dir");
            });
          }
          return yield* runner.run(request);
        });
      },
    }));
    expect(swapped).toBe(true);
    expect(target).toMatchObject({ path, branch: "inside-checkout", main: false });
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await readdir(victim)).toEqual([]);
    expect(await exists(oldHidden)).toBe(false);
  },
  true,
);

fixture(
  "refuses a worktree inside a checkout when its build folder cannot be created there",
  async ({ parent, root, host, run }) => {
    const path = join(root, "inside-readonly", "next");
    await chmod(parent, 0o555);
    try {
      const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "inside-readonly" })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
        _tag: "AppWorktreeError",
        reason: "invalid-destination",
        remediation: expect.stringMatching(/outside the project/u),
      });
      expect(await exists(path)).toBe(false);
    } finally {
      await chmod(parent, 0o755);
    }
  },
  true,
);

fixture("refuses a worktree whose move crosses file systems", async ({ parent, root, git, host, run }) => {
  const path = join(parent, "cross-device");
  const hidden = buildFolderFor(path, root);
  const originalRename = fs.rename;
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (String(to) === path || basename(String(to)) === basename(path))
      throw Object.assign(new Error("simulated cross-device move"), { code: "EXDEV" });
    return originalRename(from, to);
  });
  try {
    const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "cross-device" })));
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "invalid-destination",
      remediation: expect.stringMatching(/outside the project/u),
    });
  } finally {
    spy.mockRestore();
  }
  expect(await exists(path)).toBe(false);
  expect(await exists(hidden)).toBe(false);
  expect(await git(root, "branch", "--list", "cross-device")).toBe("");
  expect(await readdir(join(root, ".git", "worktrees")).catch(() => [])).toEqual([]);
});

fixture(
  "refuses a worktree when its destination parent is no longer its own real path",
  async ({ parent, root, git, host, run }) => {
    const path = join(root, "dest-parent", "next");
    const movedParent = join(parent, "moved-destination-parent");
    const victim = join(parent, "victim-parent");
    await mkdir(victim);
    let swapped = false;
    const exit = await run(
      Effect.exit(gitAddWorktree(host, { root, path, branch: "inside-parent" })),
      (runner) => ({
        ...runner,
        run: (request) => {
          if (
            swapped ||
            !request.args.includes("update-ref") ||
            !request.args.some((arg) => arg.includes("refs/heads/inside-parent"))
          )
            return runner.run(request);
          swapped = true;
          return Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await rename(join(root, "dest-parent"), movedParent);
              await symlink(victim, join(root, "dest-parent"), "dir");
            });
            return yield* runner.run(request);
          });
        },
      }),
    );
    expect(swapped).toBe(true);
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "changed",
    });
    expect(await exists(join(victim, "next"))).toBe(false);
    expect(await git(root, "branch", "--list", "inside-parent")).toBe("");
  },
  true,
);

for (const mode of [0o700, 0o2700] as const) {
  fixture(
    `keeps the mode of an existing empty destination (${mode.toString(8)})`,
    async ({ parent, root, host, run }) => {
      const path = join(parent, `mode-${mode.toString(8)}`);
      await mkdir(path);
      await chmod(path, mode);
      await run(gitAddWorktree(host, { root, path, branch: `mode-${mode.toString(8)}` }));
      const info = await lstat(path, { bigint: true });
      expect(Number(info.mode & 0o7777n)).toBe(mode);
    },
    true,
  );
}

fixture(
  "names each worktree registration as native Git does",
  async ({ parent, git, host, run }) => {
    const names = [
      "app.lock",
      "a..b",
      "app.lock.lock",
      ".hidden",
      "a@{b",
      "space name",
      "a*b",
      "a:b?",
      "trailing.",
      "---",
    ];
    for (const [index, name] of names.entries()) {
      const makeRepo = async (label: string) => {
        const repo = join(parent, `${label}-${index}`);
        await mkdir(repo);
        await git(repo, "init", "--quiet", "--template=", "--initial-branch=main");
        await git(repo, "config", "user.name", "Fixture");
        await git(repo, "config", "user.email", "fixture@example.test");
        await writeFile(join(repo, "tracked.txt"), "original\n");
        await git(repo, "add", ".");
        await git(repo, "commit", "--quiet", "-m", "Initial");
        return repo;
      };
      const nativeRepo = await makeRepo("native");
      const oursRepo = await makeRepo("ours");
      const nativeParent = join(parent, `dest-native-${index}`);
      const oursParent = join(parent, `dest-ours-${index}`);
      await mkdir(nativeParent);
      await mkdir(oursParent);
      await git(nativeRepo, "worktree", "add", "--quiet", "--detach", join(nativeParent, name));
      const target = await run(
        gitAddWorktree(host, {
          root: oursRepo,
          path: join(oursParent, name),
          branch: `case-${index}`,
        }),
      );
      const nativeAdmins = await readdir(join(nativeRepo, ".git", "worktrees"));
      const ourAdmins = await readdir(join(oursRepo, ".git", "worktrees"));
      expect(ourAdmins).toEqual(nativeAdmins);
      expect(await git(oursRepo, "rev-parse", `worktrees/${ourAdmins[0] ?? ""}/HEAD`)).toBe(target.head);
    }
  },
  true,
);

const adminModes = async (adminDir: string, prefix = ""): Promise<[string, number][]> => {
  const entries = await readdir(join(adminDir, prefix), { withFileTypes: true });
  const modes: [string, number][] = [];
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const info = await lstat(join(adminDir, relative), { bigint: true });
    modes.push([relative, Number(info.mode & 0o777n)]);
    if (entry.isDirectory()) modes.push(...(await adminModes(adminDir, relative)));
  }
  return modes.sort(([left], [right]) => left.localeCompare(right));
};

fixture(
  "writes worktree metadata with the same modes as native Git",
  async ({ parent, root, git, host, run }) => {
    const previousUmask = process.umask(0o022);
    try {
      const nativeRepo = join(parent, "native-modes");
      await mkdir(nativeRepo);
      await git(nativeRepo, "init", "--quiet", "--template=", "--initial-branch=main");
      await git(nativeRepo, "config", "user.name", "Fixture");
      await git(nativeRepo, "config", "user.email", "fixture@example.test");
      await writeFile(join(nativeRepo, "tracked.txt"), "original\n");
      await git(nativeRepo, "add", ".");
      await git(nativeRepo, "commit", "--quiet", "-m", "Initial");
      const nativeParent = join(parent, "native-worktrees");
      const oursParent = join(parent, "our-worktrees");
      await mkdir(nativeParent);
      await mkdir(oursParent);
      await git(nativeRepo, "worktree", "add", "--quiet", "--detach", join(nativeParent, "linked"));
      await run(gitAddWorktree(host, { root, path: join(oursParent, "linked"), branch: "linked" }));
      const nativeModes = new Map(await adminModes(join(nativeRepo, ".git", "worktrees", "linked")));
      const ourModes = await adminModes(join(root, ".git", "worktrees", "linked"));
      for (const [entry, mode] of ourModes) {
        const directory = (
          await lstat(join(root, ".git", "worktrees", "linked", entry), { bigint: true })
        ).isDirectory();
        expect(mode, entry).toBe(directory ? 0o755 : 0o644);
        const native = nativeModes.get(entry);
        if (native !== undefined) expect(mode, entry).toBe(native);
      }

      const probe = Bun.spawnSync([
        "git",
        "init",
        "--quiet",
        "--bare",
        "--ref-format=reftable",
        join(parent, "reftable-probe"),
      ]);
      if (probe.exitCode === 0) {
        const reftableRepo = join(parent, "reftable-modes");
        await mkdir(reftableRepo);
        await git(
          reftableRepo,
          "init",
          "--quiet",
          "--template=",
          "--initial-branch=main",
          "--ref-format=reftable",
        );
        await git(reftableRepo, "config", "user.name", "Fixture");
        await git(reftableRepo, "config", "user.email", "fixture@example.test");
        await writeFile(join(reftableRepo, "tracked.txt"), "original\n");
        await git(reftableRepo, "add", ".");
        await git(reftableRepo, "commit", "--quiet", "-m", "Initial");
        const reftableParent = join(parent, "reftable-worktrees");
        await mkdir(reftableParent);
        await run(
          gitAddWorktree(host, {
            root: reftableRepo,
            path: join(reftableParent, "linked"),
            branch: "linked",
          }),
        );
        const modes = await adminModes(join(reftableRepo, ".git", "worktrees", "linked"));
        for (const [entry, mode] of modes) {
          const directory = (
            await lstat(join(reftableRepo, ".git", "worktrees", "linked", entry), { bigint: true })
          ).isDirectory();
          expect(mode, entry).toBe(directory ? 0o755 : 0o644);
        }
      }
    } finally {
      process.umask(previousUmask);
    }
  },
  true,
);

fixture(
  "reports an unrecognized host Git version without workspace wording",
  async ({ parent, root, host, run }) => {
    const exit = await run(
      Effect.exit(gitAddWorktree(host, { root, path: join(parent, "version"), branch: "version" })),
      (runner) => ({
        ...runner,
        run: (request) =>
          request.args.includes("--version")
            ? Effect.succeed({ exitCode: 0, stdout: "git version unknown\n", stderr: "" })
            : runner.run(request),
      }),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = failureOutcomeFromCause(exit.cause).error as {
      readonly message?: string;
    };
    expect(error).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "git-unavailable",
      message: expect.stringMatching(/refs were not updated/u),
    });
    expect(error.message).not.toMatch(/workspace/u);
  },
);

fixture(
  "keeps outside folders untouched when the destination parent is swapped during placement",
  async ({ parent, root, git, host, run }) => {
    const base = join(root, ".worktrees");
    await mkdir(base);
    const path = join(base, "target");
    const outside = join(parent, "outside");
    await mkdir(outside);
    const backup = join(root, ".worktrees-old");
    let swapped = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (!swapped && basename(String(to)) === basename(path)) {
        swapped = true;
        await rename(base, backup);
        await symlink(outside, base, "dir");
      }
      return originalRename(from, to);
    });
    try {
      const exit = await run(Effect.exit(gitAddWorktree(host, { root, path, branch: "inside-parent" })));
      expect(swapped).toBe(true);
      expect(exit._tag).toBe("Failure");
    } finally {
      spy.mockRestore();
    }
    expect(await readdir(outside)).toEqual([]);
    expect(await exists(join(backup, "target"))).toBe(false);
    expect(await git(root, "branch", "--list", "inside-parent")).toBe("");
  },
  true,
);
