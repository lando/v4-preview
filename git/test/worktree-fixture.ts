import { test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { hostGitRunner } from "./support.ts";

type Fixture = {
  readonly parent: string;
  readonly root: string;
  readonly head: string;
  readonly git: (cwd: string, ...args: readonly string[]) => Promise<string>;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, ProcessRunner>,
    wrap?: (runner: ProcessRunner["Service"]) => ProcessRunner["Service"],
  ) => Promise<A>;
};

export const worktreeFixture = (name: string, body: (fixture: Fixture) => Promise<void>, unixOnly = false) =>
  test.skipIf(Bun.which("git") === null || (unixOnly && process.platform === "win32"))(name, async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-")));
    try {
      const root = join(parent, "repo");
      const home = join(parent, "home");
      await mkdir(root);
      await mkdir(home);
      const host = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        XDG_CONFIG_HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const shell = hostGitRunner(host);
      const git = async (cwd: string, ...args: readonly string[]) => {
        const result = await Effect.runPromise(shell.run({ cmd: "git", cwd, args }));
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      await git(root, "init", "--quiet", "--initial-branch=trunk", "--template=");
      await git(root, "config", "user.name", "Fixture");
      await git(root, "config", "user.email", "fixture@example.test");
      await writeFile(join(root, "tracked.txt"), "original\n");
      await git(root, "add", ".");
      await git(root, "commit", "--quiet", "-m", "Initial commit");
      const head = await git(root, "rev-parse", "HEAD");
      const runner = hostGitRunner({
        ...host,
        GIT_DIR: join(parent, "missing.git"),
        GIT_WORK_TREE: parent,
        GIT_INDEX_FILE: join(parent, "index"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.worktree",
        GIT_CONFIG_VALUE_0: parent,
      });
      const run: Fixture["run"] = (effect, wrap) =>
        Effect.runPromise(effect.pipe(Effect.provideService(ProcessRunner, wrap?.(runner) ?? runner)));
      await body({ parent, root, head, git, run });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
