import { expect, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { exists, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { Effect, Fiber, Stream } from "effect";

import { hiddenFolderFor, removalFolderFor } from "../src/placement.ts";
import {
  gitAddWorktree,
  gitRemoveWorktree,
  gitWorktrees,
  recoverWorktreeRemoval,
  requireRemovableWorktree,
  worktreeIncarnation,
} from "../src/worktrees.ts";
import { withMounts } from "./mounts.ts";
import { worktreeFixture as fixture, hiddenFoldersIn, onlyHiddenFolder } from "./worktree-fixture.ts";

setDefaultTimeout(30_000);

const removalFolder = (path: string, root: string) =>
  removalFolderFor(path, [root, path], join(root, ".git"));

const buildFolder = (path: string, root: string) => hiddenFolderFor(path, [root, path], join(root, ".git"));

const cleanAfterRemoval = async ({
  git,
  gitResult,
  root,
  path,
}: {
  git: (cwd: string, ...args: readonly string[]) => Promise<string>;
  gitResult: (
    cwd: string,
    ...args: readonly string[]
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  root: string;
  path: string;
}) => {
  const list = await git(root, "worktree", "list", "--porcelain");
  expect(list).not.toContain(path.split(/[\\/]/u).join("/"));
  await git(root, "worktree", "prune");
  const fsck = await gitResult(root, "fsck", "--no-progress");
  expect(fsck.exitCode).toBe(0);
};

fixture(
  "refuses an unmerged checkout before dirty file changes",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "feature");
    const target = await run(gitAddWorktree(host, { root, path, branch: "feature" }));
    await writeFile(join(path, "tracked.txt"), "feature\n");
    await git(path, "add", "tracked.txt");
    await git(path, "commit", "--quiet", "-m", "Feature commit");
    const head = await git(path, "rev-parse", "HEAD");
    await writeFile(join(path, "tracked.txt"), "dirty\n");
    const current = { ...target, head };
    const reviewed = await run(worktreeIncarnation(current, join(root, ".git")));
    const input = { root, target: current, reviewed, force: false };
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "unmerged" });
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "unmerged" });
  },
);

if (process.platform !== "win32")
  fixture(
    "never deletes what is mounted in a checkout, forced or not",
    async ({ parent, root, host, run }) => {
      const path = join(parent, "feature");
      const target = await run(gitAddWorktree(host, { root, path, branch: "feature" }));
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      for (const force of [false, true]) {
        const input = { root, target, reviewed, force };
        const refused = { reason: "not-deletable", remediation: `umount '${join(path, "data")}'` };
        await withMounts([join(path, "data")], async () => {
          await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject(refused);
          await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject(refused);
        });
      }
      expect(await exists(path)).toBe(true);
    },
  );

fixture(
  "reports the real pin refusal for an adopted worktree of a shared clone and still allows force removal",
  async ({ parent, root, git, host, run }) => {
    const borrowed = join(parent, "borrowed");
    await git(parent, "clone", "--shared", "--quiet", root, borrowed);
    const path = join(parent, "adopted-borrowed");
    await git(borrowed, "worktree", "add", "--quiet", "-b", "adopted-borrowed", path);
    const target = (await run(gitWorktrees(borrowed))).find((tree) => tree.path === path);
    if (target === undefined) throw new Error("Fixture did not list the adopted worktree.");
    const reviewed = await run(worktreeIncarnation(target, join(borrowed, ".git")));
    const input = { root: borrowed, target, reviewed, force: false };
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({
      _tag: "AppWorktreeError",
      reason: "unsupported-layout",
      message: "The repository borrows objects from another repository.",
      remediation: expect.stringMatching(/git repack -a -d.*without checking for local changes/u),
    });
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "unsupported-layout" });
    await run(gitRemoveWorktree(host, { ...input, force: true }));
    expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(false);
  },
);

fixture(
  "reports the real pin refusal for an adopted submodule worktree and still allows force removal",
  async ({ parent, root, git, host, run }) => {
    const source = join(parent, "source");
    const name = "vendor/sub";
    await git(root, "clone", "--quiet", "--", root, source);
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", "--", source, name);
    await git(root, "commit", "--quiet", "-m", "Track local submodule");
    const submodule = join(root, name);
    const commonDir = await git(submodule, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const path = join(parent, "adopted-submodule");
    await git(submodule, "worktree", "add", "--quiet", "-b", "adopted-submodule", path);
    const target = (await run(gitWorktrees(submodule))).find((tree) => tree.path === path);
    if (target === undefined) throw new Error("Fixture did not list the adopted worktree.");
    const reviewed = await run(worktreeIncarnation(target, commonDir));
    const input = { root: submodule, target, reviewed, force: false };
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({
      _tag: "AppWorktreeError",
      reason: "git-redirected",
      message: expect.stringContaining("does not lead to a trusted repository"),
      remediation: expect.stringMatching(/--force/u),
    });
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({ reason: "git-redirected" });
    await run(gitRemoveWorktree(host, { ...input, force: true }));
    expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(false);
  },
);

fixture(
  "removes a clean adopted worktree of a separate-git-dir checkout without force",
  async ({ parent, git, host, run }) => {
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
    const path = join(parent, "adopted-separate");
    await git(gitDir, "worktree", "add", "--quiet", "-b", "adopted-separate", path);
    const target = (await run(gitWorktrees(gitDir))).find((tree) => tree.path === path);
    if (target === undefined) throw new Error("Fixture did not list the adopted worktree.");
    const reviewed = await run(worktreeIncarnation(target, gitDir));
    await run(gitRemoveWorktree(host, { root: gitDir, target, reviewed, force: false }));
    expect(await Bun.file(join(path, "tracked.txt")).exists()).toBe(false);
  },
);

type WrittenKind = "tracked edit" | "new file" | "ignored file";

const writeKind = async (path: string, kind: WrittenKind) => {
  await mkdir(path, { recursive: true });
  if (kind === "tracked edit") await writeFile(join(path, "tracked.txt"), "edited\n");
  else if (kind === "new file") await writeFile(join(path, "new.txt"), "new\n");
  else await writeFile(join(path, "ignored.log"), "ignored\n");
};

const writtenFile = async (path: string, kind: WrittenKind) => {
  if (kind === "tracked edit") return readFile(join(path, "tracked.txt"), "utf8");
  if (kind === "new file") return readFile(join(path, "new.txt"), "utf8");
  return readFile(join(path, "ignored.log"), "utf8");
};

const expectedWritten = {
  "tracked edit": "edited\n",
  "new file": "new\n",
  "ignored file": "ignored\n",
} as const;

const prepareRemoval = async ({
  parent,
  root,
  git,
  host,
  run,
}: {
  parent: string;
  root: string;
  git: (cwd: string, ...args: readonly string[]) => Promise<string>;
  host: Parameters<typeof gitRemoveWorktree>[0];
  run: <A, E>(
    effect: Effect.Effect<A, E, import("@lando/sdk/services").ProcessRunner>,
    wrap?: (
      runner: import("@lando/sdk/services").ProcessRunner["Service"],
    ) => import("@lando/sdk/services").ProcessRunner["Service"],
  ) => Promise<A>;
}) => {
  await writeFile(join(root, ".gitignore"), "ignored.log\n");
  await git(root, "add", ".gitignore");
  await git(root, "commit", "--quiet", "-m", "Ignore log files");
  const path = join(parent, "target");
  const target = await run(gitAddWorktree(host, { root, path, branch: "target" }));
  const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
  return { path, input: { root, target, reviewed, force: false } };
};

if (process.platform !== "win32" && process.getuid?.() !== 0)
  fixture(
    "names a file it cannot read by its place in the checkout, not in the hidden folder",
    async ({ parent, root, git, host, run }) => {
      const { path, input } = await prepareRemoval({ parent, root, git, host, run });
      const closed = join(path, "closed");
      const originalRename = fs.rename;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (basename(String(from)) === basename(path)) await mkdir(closed, { mode: 0 });
        return originalRename(from, to);
      });
      try {
        await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({
          message: expect.stringContaining(JSON.stringify(closed)),
        });
      } finally {
        spy.mockRestore();
      }
      expect(await readdir(closed).catch((cause: NodeJS.ErrnoException) => cause.code)).toBe("EACCES");
      await fs.chmod(closed, 0o755);
    },
  );

for (const kind of ["tracked edit", "new file", "ignored file"] as const) {
  fixture(
    `keeps the ${kind} written during the removal inspection`,
    async ({ parent, root, git, host, run }) => {
      const { path, input } = await prepareRemoval({ parent, root, git, host, run });
      let wrote = false;
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)), (runner) => ({
        ...runner,
        streamWithExit: (request) => {
          if (wrote || !request.args.includes("diff-index")) return runner.streamWithExit(request);
          return Stream.unwrap(
            Effect.gen(function* () {
              const events = yield* Stream.runCollect(runner.streamWithExit(request));
              wrote = true;
              yield* Effect.promise(() => writeKind(path, kind));
              return Stream.fromIterable(events);
            }),
          );
        },
      }));
      expect(wrote).toBe(true);
      expect(exit._tag).toBe("Failure");
      expect(await writtenFile(path, kind)).toBe(expectedWritten[kind]);
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
      expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
    },
  );

  fixture(
    `keeps the ${kind} written while moving the checkout aside`,
    async ({ parent, root, git, host, run }) => {
      const { path, input } = await prepareRemoval({ parent, root, git, host, run });
      let wrote = false;
      const originalRename = fs.rename;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (!wrote && basename(String(from)) === basename(path)) {
          wrote = true;
          await writeKind(path, kind);
        }
        return originalRename(from, to);
      });
      try {
        const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
        expect(wrote).toBe(true);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure")
          expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
            _tag: "AppWorktreeError",
            reason: "dirty",
          });
      } finally {
        spy.mockRestore();
      }
      expect(await writtenFile(path, kind)).toBe(expectedWritten[kind]);
      expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
    },
  );

  fixture(
    `keeps the ${kind} written at the checkout's path while it is removed`,
    async ({ parent, root, git, host, run }) => {
      const { path, input } = await prepareRemoval({ parent, root, git, host, run });
      let wrote = false;
      const originalRename = fs.rename;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const result = await originalRename(from, to);
        if (!wrote && basename(String(from)) === basename(path)) {
          wrote = true;
          await writeKind(path, kind);
        }
        return result;
      });
      try {
        const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
        expect(wrote).toBe(true);
        expect(exit._tag).toBe("Success");
      } finally {
        spy.mockRestore();
      }
      expect(await writtenFile(path, kind)).toBe(expectedWritten[kind]);
      expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
    },
  );
}

fixture(
  "moves the checkout back when the record cannot be updated",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    let attempted = false;
    const originalUnlink = fs.unlink;
    const spy = spyOn(fs, "unlink").mockImplementation(async (file) => {
      if (!attempted && basename(String(file)) === "gitdir") {
        attempted = true;
        throw Object.assign(new Error("simulated unlink failure"), { code: "EACCES" });
      }
      return originalUnlink(file);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(attempted).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "git-failed",
        });
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
    expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
  },
);

fixture("moves the checkout back when removal is cancelled", async ({ parent, root, git, host, run }) => {
  const { path, input } = await prepareRemoval({ parent, root, git, host, run });
  const hidden = removalFolder(path, root);
  let started = false;
  const originalLstat = fs.lstat;
  const spy = spyOn(fs, "lstat").mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
    const [target, options] = args;
    if (!started && String(target) === hidden) {
      started = true;
      return new Promise((resolve) => setTimeout(resolve, 150)).then(() => originalLstat(target, options));
    }
    return originalLstat(target, options);
  }) as typeof fs.lstat);
  try {
    const exit = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(gitRemoveWorktree(host, input));
        while (!started) yield* Effect.sleep("2 millis");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(started).toBe(true);
    expect(exit._tag).toBe("Failure");
  } finally {
    spy.mockRestore();
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
  expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
});

fixture(
  "removes a clean worktree when another program closes an open file",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const handle = await open(join(path, "tracked.txt"), "r");
    const removal = run(gitRemoveWorktree(host, input));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await handle.close();
    await removal;
    expect(await exists(path)).toBe(false);
  },
  ["win32"],
);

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

fixture(
  "refuses a clean file behind a checkout filter Lando does not run with filter advice",
  async ({ parent, root, git, host, run }) => {
    const filter = "crypt";
    await git(root, "config", `filter.${filter}.smudge`, await filterCommand(parent, "smudge"));
    await git(root, "config", `filter.${filter}.clean`, await filterCommand(parent, "clean"));
    await git(root, "config", `filter.${filter}.required`, "true");
    await writeFile(join(root, ".gitattributes"), `tracked.txt filter=${filter}\n`);
    await git(root, "add", ".gitattributes");
    await git(root, "commit", "--quiet", "-m", "Select filter");
    await rm(join(root, "tracked.txt"));
    await git(root, "checkout", "--", "tracked.txt");
    const path = join(parent, "target");
    await git(root, "worktree", "add", "--quiet", "-b", "target", path);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("EXPANDED:original\n");
    expect(await git(path, "status", "--porcelain")).toBe("");
    const target = (await run(gitWorktrees(root))).find((tree) => tree.path === path);
    if (target === undefined) throw new Error("Fixture did not list the worktree.");
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: false };
    const expected = {
      _tag: "AppWorktreeError",
      reason: "dirty",
      message: expect.stringMatching(/checkout filter.*Lando does not run/iu),
      remediation: expect.stringMatching(/git status.*--force/u),
    };
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject(expected);
    await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject(expected);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("EXPANDED:original\n");
    expect(await exists(path)).toBe(true);
  },
);

type FailureDetail = {
  readonly _tag?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly remediation?: string;
};
const failureDetail = (exit: { readonly _tag: string; readonly cause?: unknown }): FailureDetail => {
  if (exit._tag !== "Failure") return {};
  return failureOutcomeFromCause(exit.cause as never).error as FailureDetail;
};

for (const kind of ["index", "sharedindex"] as const) {
  fixture(
    `refuses removal when the worktree ${kind} is a link`,
    async ({ parent, root, git, host, run }) => {
      const path = join(parent, "redirected-index");
      const target = await run(gitAddWorktree(host, { root, path, branch: "redirected-index" }));
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const admin = await git(path, "rev-parse", "--absolute-git-dir");
      if (kind === "sharedindex") {
        await git(path, "update-index", "--split-index");
        await git(path, "status", "--porcelain");
      }
      const file =
        kind === "index"
          ? join(admin, "index")
          : join(admin, (await readdir(admin)).find((name) => name.startsWith("sharedindex.")) ?? "");
      const victim = `${file}.target`;
      await rename(file, victim);
      await fs.symlink(victim, file, "file");
      const input = { root, target, reviewed, force: false };
      await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({
        reason: "git-redirected",
      });
      await expect(run(gitRemoveWorktree(host, input))).rejects.toMatchObject({
        reason: "git-redirected",
      });
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    },
    ["linux", "darwin"],
  );
}

fixture(
  "force removal verifies the incarnation after opening the checkout parent",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "force-replaced");
    const target = await run(gitAddWorktree(host, { root, path, branch: "force-replaced" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const originalOpen = fs.open;
    const parentPath = dirname(path);
    let replaced = false;
    const spy = spyOn(fs, "open").mockImplementation(((...args: Parameters<typeof fs.open>) => {
      if (!replaced && String(args[0]) === parentPath) {
        replaced = true;
        return (async () => {
          await fs.rename(path, join(parent, "original-force-replaced"));
          await mkdir(path);
          await writeFile(join(path, "KEEP"), "replacement\n");
          return originalOpen(...args);
        })();
      }
      return originalOpen(...args);
    }) as typeof fs.open);
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: true })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "worktree-changed",
        });
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(await readFile(join(path, "KEEP"), "utf8")).toBe("replacement\n");
    expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
  },
  ["linux", "darwin"],
);

fixture(
  "force removal removes the worktree record even when a folder cannot be deleted",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "undeletable");
    const target = await run(gitAddWorktree(host, { root, path, branch: "undeletable" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const kept = join(path, "kept-folder");
    await mkdir(kept);
    await writeFile(join(kept, "keep.txt"), "keep\n");
    const originalRm = fs.rm;
    const spy = spyOn(fs, "rm").mockImplementation(async (folder, options) => {
      if (basename(String(folder)) === basename(path))
        throw Object.assign(new Error("simulated delete failure"), { code: "EACCES" });
      return originalRm(folder, options);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: true })));
      expect(exit._tag).toBe("Failure");
      const error = failureDetail(exit);
      expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(path).slice(1, -1));
      expect(error.remediation).toMatch(/git worktree prune/u);
      expect(error.remediation).not.toMatch(/then retry/iu);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(kept, "keep.txt"), "utf8")).toBe("keep\n");
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(path.split(/[\\/]/u).join("/"));
  },
  ["linux", "darwin"],
);

fixture(
  "force removal deletes the user's own read-only folders",
  async ({ parent, root, host, run }) => {
    const path = join(parent, "read-only");
    const target = await run(gitAddWorktree(host, { root, path, branch: "read-only" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const folder = join(path, "folder");
    await mkdir(folder);
    await writeFile(join(folder, "file.txt"), "file\n");
    await fs.chmod(folder, 0o555);
    await run(gitRemoveWorktree(host, { root, target, reviewed, force: true }));
    expect(await exists(path)).toBe(false);
  },
  ["linux", "darwin"],
);

const commitDuring =
  (path: string, when: (request: { args: readonly string[] }) => boolean) =>
  (git: (cwd: string, ...args: readonly string[]) => Promise<string>) =>
  (runner: import("@lando/sdk/services").ProcessRunner["Service"]) => ({
    ...runner,
    run: (request: Parameters<typeof runner.run>[0]) =>
      Effect.gen(function* () {
        const result = yield* runner.run(request);
        if (when(request))
          yield* Effect.promise(() => git(path, "commit", "--quiet", "--allow-empty", "-m", "During check"));
        return result;
      }),
  });

for (const detached of [true, false] as const) {
  fixture(
    `refuses a commit made after the ${detached ? "detached worktree" : "worktree branch"} was listed`,
    async ({ parent, root, git, host, run }) => {
      const path = join(parent, "target");
      if (detached) await git(root, "worktree", "add", "--quiet", "--detach", path);
      else await run(gitAddWorktree(host, { root, path, branch: "target" }));
      const target = (await run(gitWorktrees(root))).find((tree) => tree.path === path);
      if (target === undefined) throw new Error("Fixture did not list the worktree.");
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const input = {
        root,
        target,
        reviewed,
        force: false,
        ...(detached ? {} : { branch: "target" }),
      };
      const exit = await run(
        Effect.exit(gitRemoveWorktree(host, input)),
        commitDuring(path, (request) => request.args.includes("merge-base"))(git),
      );
      expect(exit._tag).toBe("Failure");
      expect(failureDetail(exit)).toMatchObject({ _tag: "AppWorktreeError", reason: "changed" });
      const head = await git(path, "rev-parse", "HEAD");
      expect(head).not.toBe(target.head);
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    },
  );
}

fixture(
  "moves changed files back when they change after the checkout is moved aside",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    let wrote = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const result = await originalRename(from, to);
      if (!wrote && basename(String(to)) === basename(hidden)) {
        wrote = true;
        await writeFile(join(hidden, "during.txt"), "during\n");
      }
      return result;
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(wrote).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(path, "during.txt"), "utf8")).toBe("during\n");
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await exists(hidden)).toBe(false);
  },
);

fixture(
  "names the removal folder when changed files cannot be moved back",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    let wrote = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const result = await originalRename(from, to);
      if (!wrote && basename(String(to)) === basename(hidden)) {
        wrote = true;
        await writeFile(join(hidden, "during.txt"), "during\n");
        await mkdir(path);
        await writeFile(join(path, "blocker.txt"), "blocker\n");
      }
      return result;
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(wrote).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const error = failureDetail(exit);
      expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(hidden).slice(1, -1));
      expect(error.message).toMatch(/still lists it as a worktree/iu);
      expect(await readFile(join(hidden, "during.txt"), "utf8")).toBe("during\n");
    } finally {
      spy.mockRestore();
    }
  },
);

fixture(
  "cancelling during the move aside restores the checkout",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    let started = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (basename(String(from)) === basename(path)) {
        started = true;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return originalRename(from, to);
    });
    try {
      const exit = await run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(gitRemoveWorktree(host, input));
          while (!started) yield* Effect.sleep("2 millis");
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(started).toBe(true);
      expect(exit._tag).toBe("Failure");
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
      expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
      expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
    } finally {
      spy.mockRestore();
    }
  },
);

const strandRemoval = async (
  setup: Awaited<ReturnType<typeof prepareRemoval>>,
  _host: Parameters<typeof gitRemoveWorktree>[0],
  _run: Parameters<typeof prepareRemoval>[0]["run"],
  _fixtureParent: string,
) => {
  const { path } = setup;
  const hidden = removalFolder(path, setup.input.root);
  await fs.rename(path, hidden);
  await mkdir(path);
  await writeFile(join(path, "blocker.txt"), "blocker\n");
  return { ...setup, hidden };
};

fixture(
  "requireRemovableWorktree never moves a stranded removal folder",
  async ({ parent, root, git, host, run }) => {
    const setup = await prepareRemoval({ parent, root, git, host, run });
    const { path, input, hidden } = await strandRemoval(setup, host, run, parent);
    await rm(path, { recursive: true, force: true });
    const exit = await run(Effect.exit(requireRemovableWorktree(host, input)));
    expect(exit._tag).toBe("Failure");
    expect(await exists(path)).toBe(false);
    expect(await exists(hidden)).toBe(true);
  },
);

fixture(
  "recovers a removal folder left by an interrupted removal",
  async ({ parent, root, git, host, run }) => {
    const setup = await prepareRemoval({ parent, root, git, host, run });
    const { path, input, hidden } = await strandRemoval(setup, host, run, parent);
    await rm(path, { recursive: true, force: true });
    expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(true);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await exists(hidden)).toBe(false);
    await run(gitRemoveWorktree(host, input));
    expect(await exists(path)).toBe(false);
    expect(await exists(hidden)).toBe(false);
  },
);

fixture("reports a stale worktree when its parent folder is gone", async ({ parent, root, host, run }) => {
  const goneParent = join(parent, "gone");
  const path = join(goneParent, "target");
  const target = await run(gitAddWorktree(host, { root, path, branch: "gone" }));
  const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
  await rm(goneParent, { recursive: true, force: true });
  expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(false);
  await expect(run(gitRemoveWorktree(host, { root, target, reviewed, force: false }))).rejects.toMatchObject({
    reason: "stale-worktree",
  });
});

fixture(
  "returns false from recovery when the removal path's parent is a link",
  async ({ parent, root, host, run }) => {
    const realParent = join(parent, "real-parent");
    await mkdir(realParent);
    const path = join(realParent, "target");
    await run(gitAddWorktree(host, { root, path, branch: "linked-parent" }));
    await fs.rename(realParent, join(parent, "moved-parent"));
    await fs.symlink(join(parent, "moved-parent"), realParent, "dir");
    expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(false);
  },
  ["linux", "darwin"],
);

fixture(
  "moves a stranded folder back even when its Git pointer is wrong and leaves identity to preflight",
  async ({ parent, root, git, host, run }) => {
    const setup = await prepareRemoval({ parent, root, git, host, run });
    const { path, input, hidden } = await strandRemoval(setup, host, run, parent);
    await rm(path, { recursive: true, force: true });
    await writeFile(join(hidden, ".git"), `gitdir: ${join(parent, "elsewhere")}\n`);
    expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(true);
    expect(await exists(hidden)).toBe(false);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "changed" });
  },
);

fixture(
  "names a stranded removal folder when its original path is occupied",
  async ({ parent, root, git, host, run }) => {
    const setup = await prepareRemoval({ parent, root, git, host, run });
    const { path, hidden } = await strandRemoval(setup, host, run, parent);
    const exit = await run(Effect.exit(recoverWorktreeRemoval(host, { root, path })));
    expect(exit._tag).toBe("Failure");
    const error = failureDetail(exit);
    expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(hidden).slice(1, -1));
    expect(await exists(hidden)).toBe(true);
  },
);

fixture(
  "names a removal folder when Git no longer lists its record",
  async ({ parent, root, git, host, run }) => {
    const { path } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    await fs.rename(path, hidden);
    await git(root, "worktree", "prune");
    const exit = await run(Effect.exit(recoverWorktreeRemoval(host, { root, path })));
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = failureDetail(exit);
    expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(hidden).slice(1, -1));
    expect(await readFile(join(hidden, "tracked.txt"), "utf8")).toBe("original\n");
  },
);

fixture(
  "refuses and names a stranded removal folder without deleting it",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    await mkdir(hidden);
    await writeFile(join(hidden, "preserved.txt"), "preserved\n");
    const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = failureDetail(exit);
    expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(hidden).slice(1, -1));
    expect(await readFile(join(hidden, "preserved.txt"), "utf8")).toBe("preserved\n");
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
  },
);

fixture(
  "refuses a stranded removal folder after a new worktree is made at the same path",
  async ({ parent, root, git, host, run }) => {
    const { path } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    await fs.rename(path, hidden);
    await git(root, "worktree", "prune");
    await writeFile(join(hidden, "preserved.txt"), "preserved\n");
    const target = await run(gitAddWorktree(host, { root, path, branch: "replacement" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: false })));
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = failureDetail(exit);
    expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(hidden).slice(1, -1));
    expect(await readFile(join(hidden, "preserved.txt"), "utf8")).toBe("preserved\n");
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
  },
);

fixture(
  "reports an unwritable parent folder when the checkout cannot be moved aside",
  async ({ parent, root, host, run }) => {
    const path = join(root, "inside", "next");
    const target = await run(gitAddWorktree(host, { root, path, branch: "inside" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const input = { root, target, reviewed, force: false };
    const originalMode = (await fs.stat(parent)).mode & 0o7777;
    await fs.chmod(parent, 0o555);
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(exit._tag).toBe("Failure");
      const error = failureDetail(exit);
      expect(error).toMatchObject({
        _tag: "AppWorktreeError",
        message: expect.stringMatching(/could not be moved aside/iu),
        remediation: expect.stringMatching(/permissions on the parent folder.*--force/iu),
      });
      expect(error.message).toMatch(/still in place/iu);
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    } finally {
      await fs.chmod(parent, originalMode);
    }
  },
  ["linux", "darwin"],
);

fixture(
  "removes without a Git deletion step for normal and force removal",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const requests: Array<readonly string[]> = [];
    const wrap = (runner: import("@lando/sdk/services").ProcessRunner["Service"]) => ({
      ...runner,
      run: (request: Parameters<typeof runner.run>[0]) => {
        requests.push(request.args);
        return runner.run(request);
      },
      streamWithExit: (request: Parameters<typeof runner.streamWithExit>[0]) => {
        requests.push(request.args);
        return runner.streamWithExit(request);
      },
    });
    const normal = await run(Effect.exit(gitRemoveWorktree(host, input)), wrap);
    expect(normal._tag).toBe("Success");
    expect(await exists(path)).toBe(false);
    expect(requests.some((args) => args.includes("worktree") && args.includes("remove"))).toBe(false);

    const forcedPath = join(parent, "forced");
    const forcedTarget = await run(gitAddWorktree(host, { root, path: forcedPath, branch: "forced" }));
    const reviewed = await run(worktreeIncarnation(forcedTarget, join(root, ".git")));
    requests.length = 0;
    const forced = await run(
      Effect.exit(gitRemoveWorktree(host, { root, target: forcedTarget, reviewed, force: true })),
      wrap,
    );
    expect(forced._tag).toBe("Success");
    expect(await exists(forcedPath)).toBe(false);
    expect(requests.some((args) => args.includes("worktree") && args.includes("remove"))).toBe(false);
  },
);

fixture(
  "refuses a worktree locked beforehand for normal and force removal",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    await git(root, "worktree", "lock", path);
    for (const force of [false, true]) {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { ...input, force })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({ reason: "locked" });
    }
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
  },
);

fixture(
  "keeps a worktree locked during removal and still lists it",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const admin = await git(path, "rev-parse", "--absolute-git-dir");
    const hidden = removalFolder(path, root);
    let locked = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      const result = await originalRename(from, to);
      if (!locked && basename(String(to)) === basename(hidden)) {
        locked = true;
        await writeFile(join(admin, "locked"), "in use\n");
      }
      return result;
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(locked).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
          _tag: "AppWorktreeError",
          reason: "dirty",
        });
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    const list = await git(root, "worktree", "list", "--porcelain");
    expect(list).toContain(path.split(/[\\/]/u).join("/"));
    expect(list).toContain("locked");
    expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
  },
);

fixture(
  "names the build folder when deletion fails after the record is removed",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const build = buildFolder(path, root);
    let attempted = false;
    const originalRm = fs.rm;
    const spy = spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (basename(String(target)) === basename(build)) {
        attempted = true;
        throw Object.assign(new Error("simulated delete failure"), { code: "EACCES" });
      }
      return originalRm(target, options);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(attempted).toBe(true);
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const error = failureDetail(exit);
      expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(build).slice(1, -1));
    } finally {
      spy.mockRestore();
    }
    expect(await exists(build)).toBe(true);
    expect(await readFile(join(build, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await git(root, "worktree", "list", "--porcelain")).not.toContain(path.split(/[\\/]/u).join("/"));
  },
  ["linux", "darwin"],
);

fixture(
  "leaves Git clean after removal with files and reftable storage",
  async ({ parent, root, git, gitResult, host, run }) => {
    const files = await prepareRemoval({ parent, root, git, host, run });
    await run(gitRemoveWorktree(host, files.input));
    await cleanAfterRemoval({ git, gitResult, root, path: files.path });

    const probe = await gitResult(
      parent,
      "init",
      "--quiet",
      "--template=",
      "--ref-format=reftable",
      join(parent, "reftable-probe"),
    );
    if (probe.exitCode !== 0) return;
    const repo = join(parent, "reftable-repo");
    await mkdir(repo);
    await git(repo, "init", "--quiet", "--template=", "--ref-format=reftable");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.test");
    await writeFile(join(repo, "tracked.txt"), "original\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "commit", "--quiet", "-m", "Initial");
    const path = join(parent, "reftable-linked");
    const created = await run(gitAddWorktree(host, { root: repo, path, branch: "linked" }));
    await writeFile(join(path, "tracked.txt"), "changed\n");
    await git(path, "commit", "--quiet", "--all", "-m", "Change");
    await git(repo, "merge", "--quiet", "--ff-only", "linked");
    const target = { ...created, head: await git(path, "rev-parse", "HEAD") };
    const reviewed = await run(worktreeIncarnation(target, join(repo, ".git")));
    await run(gitRemoveWorktree(host, { root: repo, target, reviewed, force: false }));
    expect(await exists(path)).toBe(false);
    await cleanAfterRemoval({ git, gitResult, root: repo, path });
  },
);

fixture(
  "recovers a folder stranded after the first move and removes the worktree",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    await fs.rename(path, hidden);
    expect(await onlyHiddenFolder(dirname(path), parent)).toBe(hidden);
    expect(await readFile(join(hidden, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(true);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await exists(hidden)).toBe(false);
    await run(gitRemoveWorktree(host, input));
    expect(await exists(path)).toBe(false);
    expect(await exists(hidden)).toBe(false);
  },
);

fixture(
  "create clears a folder stranded at the build name before gitdir is unlinked",
  async ({ parent, root, git, host, run }) => {
    const { path } = await prepareRemoval({ parent, root, git, host, run });
    const hidden = removalFolder(path, root);
    const build = buildFolder(path, root);
    await fs.rename(path, hidden);
    await fs.rename(hidden, build);
    expect(await readFile(join(build, "tracked.txt"), "utf8")).toBe("original\n");
    await git(root, "worktree", "prune");
    const target = await run(gitAddWorktree(host, { root, path, branch: "after-build" }));
    expect(target.path).toBe(path);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
    expect(await exists(build)).toBe(false);
  },
);

for (const recordDeleted of [false, true] as const) {
  fixture(
    `leaves Git clean after a kill when gitdir is gone${recordDeleted ? " and the record is deleted" : ""}`,
    async ({ parent, root, git, gitResult, host, run }) => {
      const { path } = await prepareRemoval({ parent, root, git, host, run });
      const admin = await git(path, "rev-parse", "--absolute-git-dir");
      const hidden = removalFolder(path, root);
      const build = buildFolder(path, root);
      await fs.rename(path, hidden);
      await fs.rename(hidden, build);
      await fs.unlink(join(admin, "gitdir"));
      if (recordDeleted) await fs.rm(admin, { recursive: true, force: true });
      expect(await readFile(join(build, "tracked.txt"), "utf8")).toBe("original\n");
      const list = await git(root, "worktree", "list", "--porcelain");
      expect(list).not.toContain(path.split(/[\\/]/u).join("/"));
      await git(root, "worktree", "prune");
      const fsck = await gitResult(root, "fsck", "--no-progress");
      expect(fsck.exitCode).toBe(0);
      const target = await run(gitAddWorktree(host, { root, path, branch: "target" }));
      expect(target.path).toBe(path);
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
      expect(await exists(build)).toBe(false);
    },
  );
}

fixture(
  "removes a worktree when a real folder already sits at the build name",
  async ({ parent, root, git, host, run }) => {
    const path = join(parent, "leftover");
    const build = buildFolder(path, root);
    await mkdir(build, { recursive: true });
    await writeFile(join(build, "partial"), "leftover\n");
    await git(root, "worktree", "add", "--quiet", "-b", "leftover", path);
    const target = (await run(gitWorktrees(root))).find((tree) => tree.path === path);
    if (target === undefined) throw new Error("Fixture did not list the worktree.");
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await run(gitRemoveWorktree(host, { root, target, reviewed, force: false }));
    expect(await exists(path)).toBe(false);
    expect(await exists(build)).toBe(false);
    expect(await hiddenFoldersIn(dirname(path))).toEqual([]);
  },
);

for (const leftover of ["link", "file"] as const) {
  fixture(
    `refuses and puts back the checkout when the build name holds a ${leftover}`,
    async ({ parent, root, git, host, run }) => {
      const path = join(parent, "bad-leftover");
      const build = buildFolder(path, root);
      const victim = join(parent, "victim");
      await mkdir(victim);
      await writeFile(join(victim, "keep.txt"), "keep\n");
      if (leftover === "link") await fs.symlink(victim, build, "dir");
      else await writeFile(build, "not a folder\n");
      await git(root, "worktree", "add", "--quiet", "-b", "bad-leftover", path);
      const target = (await run(gitWorktrees(root))).find((tree) => tree.path === path);
      if (target === undefined) throw new Error("Fixture did not list the worktree.");
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: false })));
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const error = failureDetail(exit);
      expect(`${error.message} ${error.remediation}`).toContain(JSON.stringify(build).slice(1, -1));
      expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
      expect(await readFile(join(victim, "keep.txt"), "utf8")).toBe("keep\n");
      expect(await exists(build)).toBe(true);
      expect(await git(root, "worktree", "list", "--porcelain")).toContain(path.split(/[\\/]/u).join("/"));
    },
    ["linux", "darwin"],
  );
}

fixture(
  "keeps outside folders untouched when the checkout parent is swapped during removal",
  async ({ parent, root, host, run }) => {
    const base = join(root, ".worktrees");
    await mkdir(base);
    const path = join(base, "target");
    const target = await run(gitAddWorktree(host, { root, path, branch: "target" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const outside = join(parent, "outside");
    const victim = join(outside, "target");
    await mkdir(victim, { recursive: true });
    await writeFile(join(victim, "VICTIM"), "private\n");
    const backup = join(root, ".worktrees-old");
    let swapped = false;
    const originalRename = fs.rename;
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (!swapped && basename(String(from)) === basename(path)) {
        swapped = true;
        await fs.rename(base, backup);
        await fs.symlink(outside, base, "dir");
      }
      return originalRename(from, to);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: false })));
      expect(swapped).toBe(true);
      expect(exit._tag).toBe("Success");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(victim, "VICTIM"), "utf8")).toBe("private\n");
    expect(await fs.readdir(outside)).toEqual(["target"]);
    expect(await exists(join(backup, "target", "VICTIM"))).toBe(false);
  },
  ["linux"],
);

fixture(
  "keeps outside folders untouched when the checkout parent is swapped during forced removal",
  async ({ parent, root, host, run }) => {
    const base = join(root, ".worktrees");
    await mkdir(base);
    const path = join(base, "target");
    const target = await run(gitAddWorktree(host, { root, path, branch: "target" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    const outside = join(parent, "outside");
    const victim = join(outside, "target");
    await mkdir(victim, { recursive: true });
    await writeFile(join(victim, "VICTIM"), "private\n");
    const backup = join(root, ".worktrees-old");
    let swapped = false;
    const originalRm = fs.rm;
    const spy = spyOn(fs, "rm").mockImplementation(async (targetPath, options) => {
      if (!swapped && basename(String(targetPath)) === basename(path)) {
        swapped = true;
        await fs.rename(base, backup);
        await fs.symlink(outside, base, "dir");
      }
      return originalRm(targetPath, options);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force: true })));
      expect(swapped).toBe(true);
      expect(exit._tag).toBe("Success");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(victim, "VICTIM"), "utf8")).toBe("private\n");
    expect(await fs.readdir(outside)).toEqual(["target"]);
    expect(await exists(join(backup, "target", "VICTIM"))).toBe(false);
  },
  ["linux"],
);

fixture(
  "does not delete an outside folder linked inside the record",
  async ({ parent, root, git, host, run }) => {
    const { path, input } = await prepareRemoval({ parent, root, git, host, run });
    const admin = await git(path, "rev-parse", "--absolute-git-dir");
    const outside = join(parent, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "KEEP"), "private\n");
    const extra = join(admin, "extra");
    await mkdir(extra, { recursive: true });
    await writeFile(join(extra, "file"), "record\n");
    const moved = join(parent, "extra-moved");
    let swapped = false;
    const originalRm = fs.rm;
    const spy = spyOn(fs, "rm").mockImplementation(async (targetPath, options) => {
      if (!swapped && basename(String(targetPath)) === basename(admin)) {
        swapped = true;
        await fs.rename(extra, moved);
        await fs.symlink(outside, extra, "dir");
      }
      return originalRm(targetPath, options);
    });
    try {
      const exit = await run(Effect.exit(gitRemoveWorktree(host, input)));
      expect(swapped).toBe(true);
      expect(exit._tag).toBe("Success");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(join(outside, "KEEP"), "utf8")).toBe("private\n");
    expect(await exists(path)).toBe(false);
  },
  ["linux", "darwin"],
);

for (const force of [false, true] as const) {
  fixture(
    `refuses ${force ? "forced" : "normal"} removal when the checkout parent is swapped before the check`,
    async ({ parent, root, host, run }) => {
      const base = join(root, ".worktrees");
      await mkdir(base);
      const path = join(base, "target");
      const target = await run(gitAddWorktree(host, { root, path, branch: "target" }));
      const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
      const outside = join(parent, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "KEEP"), "private\n");
      const backup = join(root, ".worktrees-before");
      await fs.rename(base, backup);
      await fs.symlink(outside, base, "dir");
      const exit = await run(Effect.exit(gitRemoveWorktree(host, { root, target, reviewed, force })));
      expect(exit._tag).toBe("Failure");
      expect(await readdir(outside)).toEqual(["KEEP"]);
      expect(await readFile(join(outside, "KEEP"), "utf8")).toBe("private\n");
      expect(await readFile(join(backup, "target", "tracked.txt"), "utf8")).toBe("original\n");
    },
    ["linux", "darwin"],
  );
}

fixture(
  "clears a leftover at the build name before moving the checkout aside",
  async ({ parent, root, host, run }) => {
    const path = join(parent, "clear-first");
    const build = buildFolder(path, root);
    const hidden = removalFolder(path, root);
    const target = await run(gitAddWorktree(host, { root, path, branch: "clear-first" }));
    const reviewed = await run(worktreeIncarnation(target, join(root, ".git")));
    await mkdir(build, { recursive: true });
    await writeFile(join(build, "partial"), "leftover\n");
    let observed: { readonly pathExists: boolean; readonly hiddenExists: boolean } | undefined;
    const originalRm = fs.rm;
    const spy = spyOn(fs, "rm").mockImplementation(async (targetPath, options) => {
      if (observed === undefined && basename(String(targetPath)) === basename(build)) {
        observed = {
          pathExists: await exists(path),
          hiddenExists: await exists(hidden),
        };
      }
      return originalRm(targetPath, options);
    });
    try {
      await run(gitRemoveWorktree(host, { root, target, reviewed, force: false }));
    } finally {
      spy.mockRestore();
    }
    expect(observed).toEqual({ pathExists: true, hiddenExists: false });
    expect(await exists(path)).toBe(false);
    expect(await exists(build)).toBe(false);
    expect(await exists(hidden)).toBe(false);
  },
);

const interruptSecondMove = async (
  host: Parameters<typeof prepareRemoval>[0]["host"],
  run: Parameters<typeof prepareRemoval>[0]["run"],
  input: Awaited<ReturnType<typeof prepareRemoval>>["input"],
  build: string,
) => {
  const originalRename = fs.rename;
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await originalRename(from, to);
    if (basename(String(to)) === basename(build)) throw new Error("interrupted after second move");
  });
  try {
    expect((await run(Effect.exit(gitRemoveWorktree(host, input))))._tag).toBe("Failure");
  } finally {
    spy.mockRestore();
  }
  expect(await exists(build)).toBe(true);
};

fixture("recovers the same checkout after the second move before unlinking gitdir", async (ctx) => {
  const { root, host, git, run } = ctx;
  const { path, input } = await prepareRemoval(ctx);
  const build = buildFolder(path, root);
  const admin = await git(path, "rev-parse", "--absolute-git-dir");
  await writeFile(join(path, "tracked.txt"), "saved\n");
  await git(path, "stash", "push", "-q");
  const stash = await git(root, "rev-parse", "refs/stash");
  const log = await readFile(join(admin, "logs", "HEAD"));
  await interruptSecondMove(host, run, input, build);
  await writeFile(join(build, "note"), "keep");
  expect(await run(recoverWorktreeRemoval(host, { root, path }))).toBe(true);
  expect(await run(worktreeIncarnation(input.target, join(root, ".git")))).toEqual(input.reviewed);
  expect(await readFile(join(admin, "logs", "HEAD"))).toEqual(log);
  expect(await git(path, "rev-parse", "refs/stash")).toBe(stash);
  expect(await readFile(join(path, "note"), "utf8")).toBe("keep");
  await expect(run(requireRemovableWorktree(host, input))).rejects.toMatchObject({ reason: "dirty" });
});

fixture("a copy at the destination cannot authorize clearing the stranded original", async (ctx) => {
  const { root, host, run } = ctx;
  const { path, input } = await prepareRemoval(ctx);
  const build = buildFolder(path, root);
  await interruptSecondMove(host, run, input, build);
  await fs.cp(build, path, { recursive: true });
  await writeFile(join(build, "note"), "only copy");
  const reviewed = await run(worktreeIncarnation(input.target, join(root, ".git")));
  for (const force of [false, true]) {
    const retry = { ...input, reviewed, force };
    await expect(run(requireRemovableWorktree(host, retry))).rejects.toMatchObject({
      reason: "worktree-changed",
    });
    await expect(run(gitRemoveWorktree(host, retry))).rejects.toMatchObject({ reason: "worktree-changed" });
  }
  expect(await readFile(join(build, "note"), "utf8")).toBe("only copy");
  expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("original\n");
});

for (const conflict of [
  "unmarked",
  "copy",
  "copied registration",
  "two folders",
  "changed pointer",
] as const) {
  fixture(`does not restore a build folder with uncertain ownership: ${conflict}`, async (ctx) => {
    const { root, host, run, parent } = ctx;
    const { path, input } = await prepareRemoval(ctx);
    const build = buildFolder(path, root);
    if (conflict === "unmarked") await rename(path, build);
    else await interruptSecondMove(host, run, input, build);
    if (conflict === "copy") {
      const parked = join(parent, "original");
      await rename(build, parked);
      await fs.cp(parked, build, { recursive: true });
    }
    if (conflict === "copied registration") {
      const admin = join(root, ".git", "worktrees", "target");
      const parked = join(parent, "original-registration");
      await rename(admin, parked);
      await fs.cp(parked, admin, { recursive: true });
    }
    if (conflict === "two folders") await mkdir(removalFolder(path, root));
    if (conflict === "changed pointer") await writeFile(join(build, ".git"), "gitdir: /elsewhere\n");
    await writeFile(join(build, "note"), "keep");
    await expect(run(recoverWorktreeRemoval(host, { root, path }))).rejects.toMatchObject({
      reason: "worktree-changed",
    });
    expect(await exists(path)).toBe(false);
    expect(await readFile(join(build, "note"), "utf8")).toBe("keep");
  });
}

fixture("an occupied destination keeps both folders without recommending deletion", async (ctx) => {
  const { root, host, run } = ctx;
  const { path, input } = await prepareRemoval(ctx);
  const build = buildFolder(path, root);
  await interruptSecondMove(host, run, input, build);
  await mkdir(path);
  await writeFile(join(path, "note"), "new");
  await writeFile(join(build, "note"), "original");
  const exit = await run(Effect.exit(recoverWorktreeRemoval(host, { root, path })));
  expect(exit._tag).toBe("Failure");
  const error = failureDetail(exit);
  expect(error.remediation).not.toMatch(/delete|prune/i);
  expect(await readFile(join(path, "note"), "utf8")).toBe("new");
  expect(await readFile(join(build, "note"), "utf8")).toBe("original");
});
