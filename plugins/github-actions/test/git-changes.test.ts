import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { ProcessExecError, ProcessTimeoutError } from "@lando/sdk/errors";
import { HostEnvironment, ProcessRunner } from "@lando/sdk/services";
import { Effect, Layer, Stream } from "effect";
import { readGitChanges } from "../src/operations.ts";

const sandbox = async () => {
  const path = await mkdtemp(join(tmpdir(), "lando-git-changes-"));
  const config = join(path, "empty.gitconfig");
  await writeFile(config, "");
  return { path, config, [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }) };
};
type Sandbox = Awaited<ReturnType<typeof sandbox>>;

const git = async (box: Sandbox, cwd: string, args: readonly string[], input?: string) => {
  const child = Bun.spawn({
    cmd: ["git", ...args],
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: box.config,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Lando",
      GIT_AUTHOR_EMAIL: "lando@example.test",
      GIT_COMMITTER_NAME: "Lando",
      GIT_COMMITTER_EMAIL: "lando@example.test",
    },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trimEnd();
};

/** Write (string) or delete (null) files, then commit everything. */
const commit = async (box: Sandbox, repo: string, files: Readonly<Record<string, string | null>>) => {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await rm(join(repo, path));
    else {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), content);
    }
  }
  await git(box, repo, ["add", "-A"]);
  await git(box, repo, ["commit", "-q", "--allow-empty", "-m", "change"]);
};

/** A `main` branch with shared history and a checked-out `feature` branch forked from it. */
const forkedRepository = async (box: Sandbox, feature: Readonly<Record<string, string | null>>) => {
  const repo = join(box.path, "repo");
  await mkdir(repo);
  await git(box, repo, ["init", "-q", "-b", "main"]);
  await commit(box, repo, { "README.md": "readme\n", "old/name.txt": "moved\n", "gone.txt": "bye\n" });
  await git(box, repo, ["switch", "-q", "-c", "feature"]);
  await commit(box, repo, feature);
  return repo;
};

const read = (root: string, base: string) =>
  Effect.runPromise(readGitChanges({ root, base }).pipe(Effect.provide(processRunnerLayer)));
const push = (root: string, base: string, ref = "refs/heads/main") =>
  Effect.runPromise(
    readGitChanges({ root, base, event: "push", ref }).pipe(Effect.provide(processRunnerLayer)),
  );
const failure = (root: string, base: string, event: "push" | "pull_request" = "pull_request") =>
  Effect.runPromise(
    readGitChanges({ root, base, event }).pipe(
      Effect.flip,
      Effect.map((error) => error.reason),
      Effect.provide(processRunnerLayer),
    ),
  );

describe.skipIf(Bun.which("git") === null)("readGitChanges with host git", () => {
  it("compares diverged tips from the merge base for a PR and directly for a force push", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "src/app/main.ts": "export {};\n", "README.md": "changed\n" });
    await git(box, repo, ["switch", "-q", "main"]);
    await commit(box, repo, { "docs/later.md": "only on main\n" });
    await git(box, repo, ["switch", "-q", "feature"]);

    await writeFile(join(repo, "unstaged.txt"), "ignored");
    const before = await git(box, repo, ["rev-parse", "main"]);
    const head = await git(box, repo, ["rev-parse", "HEAD"]);
    expect(await read(join(repo, "src"), "main")).toEqual({
      base: { ref: "main", commit: before, branch: "main" },
      mergeBase: await git(box, repo, ["rev-parse", "main~1"]),
      head,
      changedFiles: ["README.md", "src/app/main.ts"],
    });
    expect(await push(repo, before)).toEqual({
      before: { ref: before, commit: before },
      head,
      commitCount: 1,
      changedFiles: ["README.md", "docs/later.md", "src/app/main.ts"],
    });
    expect(await push(repo, "HEAD")).toMatchObject({ commitCount: 0, changedFiles: [] });
  });

  it("refuses ambiguous push tips even when git would silently pick a tag", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "added.txt": "new" });
    await git(box, repo, ["tag", "main"]);
    await git(box, repo, ["config", "core.warnAmbiguousRefs", "false"]);
    await git(box, repo, ["config", "color.ui", "always"]);
    await git(box, repo, ["config", "color.advice", "always"]);
    expect(await failure(repo, "main", "push")).toBe("ambiguous-base");
    expect(await failure(repo, "main~0", "push")).toBe("ambiguous-base");

    // Different Git versions decorate or terminate the diagnostic differently.
    const withDecoratedWarning = Effect.gen(function* () {
      const runner = yield* ProcessRunner;
      const decorated = ProcessRunner.of({
        ...runner,
        run: (request) =>
          runner
            .run(request)
            .pipe(
              Effect.map((result) =>
                request.args.includes("core.warnAmbiguousRefs=true")
                  ? { ...result, stderr: `\u001b[33m${result.stderr.trimEnd()}\u001b[0m\r\n` }
                  : result,
              ),
            ),
      });
      return yield* readGitChanges({ root: repo, base: "main", event: "push" }).pipe(
        Effect.flip,
        Effect.provideService(ProcessRunner, decorated),
      );
    });
    expect(
      (await Effect.runPromise(withDecoratedWarning.pipe(Effect.provide(processRunnerLayer)))).reason,
    ).toBe("ambiguous-base");

    expect(await push(repo, "refs/heads/main")).toMatchObject({ changedFiles: ["added.txt"] });
    expect(await push(repo, "refs/tags/main")).toMatchObject({ changedFiles: [] });
  });

  it("counts through 1,000 before bypassing path filters on the next commit", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, {});
    // Import a linear history in one process so the boundary test stays cheap on Windows.
    const entry =
      "commit refs/heads/long\ncommitter Lando <lando@example.test> 1000000000 +0000\ndata 1\nx\n\n";
    await git(box, repo, ["fast-import", "--quiet"], entry.repeat(1002));
    await git(box, repo, ["switch", "-q", "long"]);
    expect(await push(repo, "HEAD~1000")).toMatchObject({ commitCount: 1000, changedFiles: [] });
    const large = await push(repo, "HEAD~1001");
    expect(large).toMatchObject({ commitCount: 1001, pathFilters: "always-run" });
    expect(large).not.toHaveProperty("changedFiles");
  });

  it("refuses new branches and missing history without guessing a previous tip", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, {});
    expect(await failure(repo, "0".repeat(40), "push")).toBe("new-branch");
    expect(await failure(repo, "missing", "push")).toBe("unknown-base");
    await commit(box, repo, {});
    const parent = await git(box, repo, ["rev-parse", "HEAD~1"]);
    await rm(join(repo, ".git", "objects", parent.slice(0, 2), parent.slice(2)));
    expect(await failure(repo, "main", "push")).toBe("incomplete-history");
  });

  it("ignores staged, unstaged, and untracked changes", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "committed.txt": "yes\n" });
    await writeFile(join(repo, "README.md"), "unstaged\n");
    await writeFile(join(repo, "staged.txt"), "staged\n");
    await git(box, repo, ["add", "staged.txt"]);
    await writeFile(join(repo, "untracked.txt"), "untracked\n");

    expect((await read(repo, "main")).changedFiles).toEqual(["committed.txt"]);
  });

  it("reports both paths of a rename and the path of a deletion", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, {
      "old/name.txt": null,
      "new/name.txt": "moved\n",
      "gone.txt": null,
    });

    expect((await read(repo, "main")).changedFiles).toEqual(["gone.txt", "new/name.txt", "old/name.txt"]);
  });

  it("keeps paths with spaces, non-ASCII characters, and newlines exact", async () => {
    await using box = await sandbox();
    const names = [
      "dir with space/a b.txt",
      "naïve/ünïcødé ✓.md",
      ...(process.platform === "win32" ? [] : ["line\nbreak.txt"]),
    ];
    const repo = await forkedRepository(box, Object.fromEntries(names.map((name) => [name, "x\n"])));

    expect((await read(repo, "main")).changedFiles.toSorted()).toEqual(names.toSorted());
  });

  it("compares the repository at root even when the environment selects another one", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "feature.txt": "x\n" });
    const other = join(box.path, "other");
    await mkdir(other);
    await git(box, other, ["init", "-q", "-b", "main"]);
    await commit(box, other, { "other.txt": "x\n" });
    await git(box, other, ["switch", "-q", "-c", "feature"]);
    await commit(box, other, { "elsewhere.txt": "x\n" });
    // A git hook exports these, and `lando github-actions:plan --diff` may run from one.
    const hookEnvironment = {
      ...process.env,
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, ".git", "index"),
    };

    const comparison = await Effect.runPromise(
      readGitChanges({ root: repo, base: "main" }).pipe(
        Effect.provide(processRunnerLayer),
        Effect.provideService(HostEnvironment, hookEnvironment),
      ),
    );

    expect({ head: comparison.head, changedFiles: comparison.changedFiles }).toEqual({
      head: await git(box, repo, ["rev-parse", "HEAD"]),
      changedFiles: ["feature.txt"],
    });
  });

  it("passes configuration from the environment through to git", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "feature.txt": "x\n" });
    await git(box, repo, ["update-ref", "refs/remotes/upstream/main", "main"]);
    // `upstream/main` names a branch only when git knows the remote, here only from the environment.
    const configured = {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.upstream.url",
      GIT_CONFIG_VALUE_0: "https://example.test/upstream.git",
    };
    const branch = (env: Readonly<Record<string, string | undefined>>) =>
      Effect.runPromise(
        readGitChanges({ root: repo, base: "upstream/main" }).pipe(
          Effect.map((comparison) => comparison.base.branch),
          Effect.provide(processRunnerLayer),
          Effect.provideService(HostEnvironment, env),
        ),
      );

    expect([await branch(process.env), await branch(configured)]).toEqual([undefined, "main"]);
  });

  it("keeps a byte order mark that starts the first changed path", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "\uFEFFbom.txt": "x\n" });

    expect((await read(repo, "main")).changedFiles).toEqual(["\uFEFFbom.txt"]);
  });

  it("names the base branch only for a branch or remote-tracking branch ref", async () => {
    await using box = await sandbox();
    const upstream = await forkedRepository(box, {});
    await git(box, upstream, ["switch", "-q", "main"]);
    await git(box, upstream, ["tag", "v1"]);
    await git(box, upstream, ["tag", "same-name"]);
    await git(box, upstream, ["branch", "same-name"]);
    const clone = join(box.path, "clone");
    await git(box, box.path, ["clone", "-q", pathToFileURL(upstream).href, clone]);
    await git(box, clone, ["fetch", "-q", "origin", "refs/tags/*:refs/tags/*", "same-name:same-name"]);
    await git(box, clone, ["switch", "-q", "-c", "topic"]);
    await commit(box, clone, { "topic.txt": "topic\n" });
    const sha = await git(box, clone, ["rev-parse", "origin/main"]);

    const branches: Record<string, string | undefined> = {};
    for (const base of [
      "main",
      "refs/heads/main",
      "origin/main",
      "refs/remotes/origin/main",
      "origin",
      "v1",
      sha,
      "main~0",
      "same-name",
    ]) {
      const comparison = await read(clone, base);
      expect({ base, commit: comparison.base.commit, files: comparison.changedFiles }).toEqual({
        base,
        commit: sha,
        files: ["topic.txt"],
      });
      branches[base] = comparison.base.branch;
    }
    expect(branches).toEqual({
      main: "main",
      "refs/heads/main": "main",
      "origin/main": "main",
      "refs/remotes/origin/main": "main",
      origin: "main",
      v1: undefined,
      [sha]: undefined,
      "main~0": undefined,
      "same-name": undefined,
    });
  });

  it("refuses a base without shared history", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, { "feature.txt": "x\n" });
    await git(box, repo, ["switch", "-q", "--orphan", "unrelated"]);
    await commit(box, repo, { "other.txt": "x\n" });

    expect(await failure(repo, "feature")).toBe("no-merge-base");
  });

  it("refuses a base that does not resolve to a local commit", async () => {
    await using box = await sandbox();
    const repo = await forkedRepository(box, {});

    expect([await failure(repo, "-x"), await failure(repo, "HEAD:README.md")]).toEqual([
      "unknown-base",
      "unknown-base",
    ]);
  });

  it("refuses a repository without commits", async () => {
    await using box = await sandbox();
    const empty = join(box.path, "empty");
    await mkdir(empty);
    await git(box, empty, ["init", "-q", "-b", "main"]);

    expect(await failure(empty, "main")).toBe("head-unborn");
  });

  it("refuses a root that is missing or not a directory as outside a work tree", async () => {
    await using box = await sandbox();
    const file = join(box.path, "file.txt");
    await writeFile(file, "");

    expect(await failure(join(box.path, "missing"), "main")).toBe("not-a-work-tree");
    expect(await failure(file, "main")).toBe("not-a-work-tree");
  });

  it("accepts 3,000 changed files and refuses 3,001", async () => {
    await using box = await sandbox();
    const files = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`f/${index}.txt`, ""]));
    const repo = await forkedRepository(box, files(3000));
    expect((await read(repo, "main")).changedFiles).toHaveLength(3000);

    await commit(box, repo, { "f/3000.txt": "" });
    expect(await failure(repo, "main")).toBe("too-many-changes");
    expect(await failure(repo, "main", "push")).toBe("too-many-changes");
    const tag = await push(repo, "main", "refs/tags/v1");
    expect(tag).toMatchObject({ pathFilters: "tag", before: { ref: "main" } });
    expect(tag).not.toHaveProperty("changedFiles");
  });
});

it("reports a git that cannot start or answer in time without its output", async () => {
  const failingRunner = (error: ProcessExecError | ProcessTimeoutError) =>
    Layer.succeed(
      ProcessRunner,
      ProcessRunner.of({
        run: () => Effect.fail(error),
        stream: () => Stream.fail(error),
        streamWithExit: () => Stream.fail(error),
      }),
    );
  const reason = (error: ProcessExecError | ProcessTimeoutError) =>
    Effect.runPromise(
      readGitChanges({ root: ".", base: "main" }).pipe(Effect.flip, Effect.provide(failingRunner(error))),
    );
  const missing = await reason(
    new ProcessExecError({ message: "spawn git ENOENT /secret", cmd: "git", remediation: "Install git." }),
  );
  const slow = await reason(
    new ProcessTimeoutError({
      message: "git timed out in /secret",
      cmd: "git",
      elapsedMs: 10_000,
      remediation: "Retry.",
    }),
  );

  expect([missing.reason, slow.reason]).toEqual(["git-unavailable", "timeout"]);
  expect(JSON.stringify([missing, slow])).not.toContain("/secret");
});
